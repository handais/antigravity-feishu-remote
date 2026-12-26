import fs from 'node:fs';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import { buildCard, sanitizeForFeishuMarkdown, splitMarkdownChunks, stampCardThreadRoot } from './feishu-cards.mjs';
import { isImageFilePath, resolveFeishuFileType } from './media.mjs';
import { isSensitiveFilePath } from './security.mjs';

export * from './feishu-cards.mjs';

const TRANSIENT_NET_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNABORTED', 'UND_ERR_SOCKET', 'ERR_SOCKET_CONNECTION_TIMEOUT']);
const TRANSIENT_MSG_RE = /socket disconnected|before secure tls|tls connection|socket hang up|network error|timed out/i;
let msgUuidSeq = 0;

export function isTransientNetworkError(err) {
  if (!err) return false;
  if (TRANSIENT_NET_CODES.has(String(err?.code || err?.cause?.code || '').toUpperCase())) return true;
  const status = Number(err?.response?.status);
  if (status === 502 || status === 503 || status === 504) return true;
  return TRANSIENT_MSG_RE.test(String(err?.message || err || ''));
}

const SECRET_KEY_RE = /(?:authorization|cookie|secret|token|password|passwd|credential|private[_-]?key|api[_-]?key)/i;
const SECRET_STR_RE = /\b(Bearer|Basic|Token)\s+[^\s"',;]{4,}/gi;
const SECRET_KV_RE = /\b(app_secret|client_secret|access_token|refresh_token|tenant_access_token|user_access_token|app_access_token|api_key|private_key|password|passwd|secret)(\s*[=:]\s*)([^\s&"',;]+)/gi;
const redactStr = (s) => String(s).replace(SECRET_STR_RE, '$1 [REDACTED]').replace(SECRET_KV_RE, '$1$2[REDACTED]');

function summarizeAxiosLikeError(obj) {
  if (!obj || typeof obj !== 'object') return null;
  try {
    const looksAxios = Boolean(obj.isAxiosError || ('config' in obj && ('response' in obj || 'request' in obj || obj.config?.headers || obj.config?.url)));
    if (!looksAxios) return null;
    const parts = [obj.code && `code=${obj.code}`, obj.response?.status && `status=${obj.response.status}`, obj.response?.data?.code && `apiCode=${obj.response.data.code}`].filter(Boolean);
    const msg = typeof obj.message === 'string' && obj.message ? redactStr(obj.message) : 'HTTP error';
    return `${msg}${parts.length ? ` (${parts.join(', ')})` : ''}`;
  } catch { return null; }
}

function summarizeLogArg(arg, depth = 0, seen = new WeakSet()) {
  if (arg === null || arg === undefined) return arg;
  if (typeof arg === 'string') return redactStr(arg);
  if (typeof arg !== 'object') return arg;
  if (Buffer.isBuffer(arg) || ArrayBuffer.isView(arg)) return '[Buffer]';
  if (arg instanceof ArrayBuffer) return '[ArrayBuffer]';
  if (seen.has(arg)) return '[Circular]';
  if (depth > 6) return '[Truncated]';
  const axiosSum = summarizeAxiosLikeError(arg);
  if (axiosSum !== null) return axiosSum;
  seen.add(arg);
  try {
    if (Array.isArray(arg)) {
      const mapped = arg.map((item) => summarizeLogArg(item, depth + 1, seen));
      return mapped.length === 1 && typeof mapped[0] === 'string' ? mapped[0] : mapped;
    }
    const out = arg instanceof Error
      ? { name: (() => { try { return arg.name; } catch { return 'Error'; } })(), message: (() => { try { return redactStr(arg.message); } catch { return '[Unreadable]'; } })() }
      : {};
    for (const k of Object.keys(arg)) {
      if (SECRET_KEY_RE.test(k)) { out[k] = '[REDACTED]'; continue; }
      let v;
      try { v = arg[k]; } catch { out[k] = '[Unreadable]'; continue; }
      out[k] = summarizeLogArg(v, depth + 1, seen);
    }
    if (arg instanceof Error && 'cause' in arg && !('cause' in out)) {
      try { out.cause = summarizeLogArg(arg.cause, depth + 1, seen); } catch { out.cause = '[Unreadable]'; }
    }
    return out;
  } finally {
    seen.delete(arg);
  }
}

export function createStderrLogger(prefix = 'lark') {
  const emit = (lvl) => (...a) => console.error(`[${prefix}:${lvl}]`, ...a.map((x) => summarizeLogArg(x)));
  return { error: emit('error'), warn: emit('warn'), info: emit('info'), debug: () => {}, trace: () => {} };
}

export const resolveLarkDomain = (d) => (String(d || '').toLowerCase() === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu);

export function createFeishuClient(config, { quiet = true } = {}) {
  const appId = config?.feishu?.appId?.trim(), appSecret = config?.feishu?.appSecret?.trim();
  if (!appId || !appSecret) throw new Error('Feishu appId and appSecret are required.');
  return new Lark.Client({ appId, appSecret, domain: resolveLarkDomain(config?.feishu?.domain), disableTokenCache: false, logger: createStderrLogger('lark-api'), loggerLevel: quiet ? Lark.LoggerLevel.warn : Lark.LoggerLevel.info });
}

export function assertLarkOk(res, action) {
  if (res && typeof res.code === 'number' && res.code !== 0) throw new Error(`Feishu ${action} failed (code=${res.code}): ${res.msg || 'unknown error'}`);
}

export function unwrapLarkError(err, action) {
  const apiMsg = err?.response?.data?.msg || err?.response?.data?.error?.message || '';
  return apiMsg ? new Error(`Feishu ${action} failed (code=${err?.response?.data?.code ?? '?'}): ${apiMsg}`) : (err instanceof Error ? err : new Error(String(err)));
}

export async function withLarkRetry(action, callFn, { retryDelayMs = 600, networkRetryDelayMs = 350 } = {}) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await callFn();
      const rc = Number(res?.code);
      if ((rc === 230020 || rc === 429) && attempt === 0) { await new Promise((r) => setTimeout(r, retryDelayMs)); continue; }
      assertLarkOk(res, action);
      return res;
    } catch (err) {
      const code = Number(err?.response?.data?.code ?? err?.code);
      if ((code === 230020 || code === 429 || Number(err?.response?.status) === 429) && attempt === 0) { await new Promise((r) => setTimeout(r, retryDelayMs)); continue; }
      if (attempt === 0 && isTransientNetworkError(err)) { await new Promise((r) => setTimeout(r, networkRetryDelayMs)); continue; }
      throw err;
    }
  }
}

async function sendMsg(client, action, { messageId = '', receiveId = '', receiveIdType = 'open_id', msgType, content, replyInThread = false, retry = false }) {
  const uuid = retry ? `fr-${process.pid}-${Date.now().toString(36)}-${(++msgUuidSeq).toString(36)}` : '';
  const serialized = JSON.stringify(content);
  const invoke = () => messageId
    ? client.im.v1.message.reply({ path: { message_id: messageId }, data: { msg_type: msgType, content: serialized, ...(replyInThread ? { reply_in_thread: true } : {}), ...(uuid ? { uuid } : {}) } })
    : client.im.v1.message.create({ data: { receive_id: receiveId, msg_type: msgType, content: serialized, ...(uuid ? { uuid } : {}) }, params: { receive_id_type: receiveIdType } });
  const res = retry ? await withLarkRetry(action, invoke) : await invoke();
  if (!retry) assertLarkOk(res, action);
  return res?.data?.message_id || '';
}

export const sendCard = (client, { receiveId, receiveIdType = 'open_id', card }) => sendMsg(client, 'sendCard', { receiveId, receiveIdType, msgType: 'interactive', content: card, retry: true });
export const sendText = (client, { receiveId, receiveIdType = 'open_id', text }) => sendMsg(client, 'sendText', { receiveId, receiveIdType, msgType: 'text', content: { text: String(text || '') } });
export const replyText = (client, { messageId, text, replyInThread = false }) => sendMsg(client, 'replyText', { messageId, msgType: 'text', content: { text: String(text || '') }, replyInThread });
export const replyCard = (client, { messageId, card, replyInThread = false }) =>
  sendMsg(client, 'replyCard', { messageId, msgType: 'interactive', content: replyInThread && messageId ? stampCardThreadRoot(card, messageId) : card, replyInThread, retry: true });
export const patchCard = (client, { messageId, card }) =>
  withLarkRetry('patchCard', () => client.im.v1.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }));

export async function deliverFinalCard(
  client,
  { replyMessageId = '', replyTargetMessageId = '', replyInThread = false, chatId = '', receiveId = '', receiveIdType = 'chat_id', title, template, markdown, footer = '', buttonRows = [] },
) {
  const chunks = splitMarkdownChunks(sanitizeForFeishuMarkdown(markdown), 7000, { maxUtf8Bytes: 22_000 });
  const targetId = chatId || receiveId, targetType = chatId ? 'chat_id' : receiveIdType, sentIds = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const isLast = i === chunks.length - 1;
    const rawCard = buildCard({ title: chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title, template, markdown: chunks[i], footer: isLast ? footer : '', buttonRows: isLast ? buttonRows : [] });
    const card = replyInThread && replyTargetMessageId ? stampCardThreadRoot(rawCard, replyTargetMessageId) : rawCard;
    if (i === 0 && replyMessageId) {
      try { await patchCard(client, { messageId: replyMessageId, card }); sentIds.push(replyMessageId); continue; } catch {}
    }
    const msgId = replyTargetMessageId
      ? await replyCard(client, { messageId: replyTargetMessageId, card, replyInThread })
      : targetId ? await sendCard(client, { receiveId: targetId, receiveIdType: targetType, card }) : '';
    if (msgId) sentIds.push(msgId);
  }
  return sentIds;
}

function assertSafeLocalFile(filePath, maxBytes, label) {
  if (isSensitiveFilePath(filePath)) throw new Error(`出于隐私与安全保护，拒绝外发敏感文件：${path.basename(String(filePath || ''))}`);
  let stat;
  try { stat = fs.statSync(filePath); } catch { throw new Error(`文件不存在：${filePath}`); }
  if (!stat.isFile()) throw new Error(`目标路径不是普通文件：${filePath}`);
  if (stat.size === 0) throw new Error(`文件为空（0 字节），飞书不支持上传空文件：${path.basename(filePath)}`);
  if (stat.size > maxBytes) throw new Error(`${label}大小超出飞书限制（最大 ${(maxBytes / 1048576).toFixed(0)} MB）：${path.basename(filePath)}`);
  return stat;
}

async function sendUploadedMedia(client, { kind, receiveId, receiveIdType = 'open_id', filePath, replyToMessageId = '', replyInThread = false }) {
  const isImg = kind === 'image';
  const stat = assertSafeLocalFile(filePath, isImg ? 10 * 1024 * 1024 : 30 * 1024 * 1024, isImg ? '图片' : '文件');
  const fileName = path.basename(filePath), fileType = isImg ? '' : resolveFeishuFileType(filePath), upAct = isImg ? 'uploadImage' : 'uploadFile';
  let upRes;
  try {
    upRes = isImg
      ? await client.im.v1.image.create({ data: { image_type: 'message', image: fs.createReadStream(filePath) } })
      : await client.im.v1.file.create({ data: { file_type: fileType, file_name: fileName, file: fs.createReadStream(filePath) } });
  } catch (err) { throw unwrapLarkError(err, upAct); }
  assertLarkOk(upRes, upAct);
  const key = isImg ? (upRes?.data?.image_key || upRes?.image_key || '') : (upRes?.data?.file_key || upRes?.file_key || '');
  if (!key) throw new Error(`Feishu ${upAct} returned empty ${isImg ? 'image_key' : 'file_key'}`);
  let messageId;
  try {
    messageId = await sendMsg(client, isImg ? 'sendImage' : 'sendFile', { messageId: replyToMessageId || '', receiveId, receiveIdType, msgType: kind, content: isImg ? { image_key: key } : { file_key: key }, replyInThread: Boolean(replyInThread && replyToMessageId) });
  } catch (err) { throw unwrapLarkError(err, isImg ? 'sendImage' : 'sendFile'); }
  return isImg ? { messageId, imageKey: key, kind: 'image', fileName, sizeBytes: stat.size } : { messageId, fileKey: key, fileType, kind: 'file', fileName, sizeBytes: stat.size };
}

export const uploadAndSendImage = (client, opts) => sendUploadedMedia(client, { ...opts, kind: 'image' });
export const uploadAndSendFile = (client, opts) => sendUploadedMedia(client, { ...opts, kind: 'file' });
export const sendLocalMedia = (client, { forceFile = false, ...opts }) => sendUploadedMedia(client, { ...opts, kind: !forceFile && isImageFilePath(opts.filePath) ? 'image' : 'file' });
