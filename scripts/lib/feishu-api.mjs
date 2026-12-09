import fs from 'node:fs';
import path from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import { buildCard, sanitizeForFeishuMarkdown, splitMarkdownChunks, stampCardThreadRoot } from './feishu-cards.mjs';
import { isImageFilePath, resolveFeishuFileType } from './media.mjs';
import { isSensitiveFilePath } from './security.mjs';

export * from './feishu-cards.mjs';

export function createStderrLogger(prefix = 'lark') {
  return {
    error: (...a) => console.error(`[${prefix}:error]`, ...a),
    warn: (...a) => console.error(`[${prefix}:warn]`, ...a),
    info: (...a) => console.error(`[${prefix}:info]`, ...a),
    debug: () => {},
    trace: () => {},
  };
}

export const resolveLarkDomain = (domainStr) =>
  String(domainStr || '').toLowerCase() === 'lark' ? Lark.Domain.Lark : Lark.Domain.Feishu;

export function createFeishuClient(config, { quiet = true } = {}) {
  const appId = config?.feishu?.appId?.trim();
  const appSecret = config?.feishu?.appSecret?.trim();
  if (!appId || !appSecret) throw new Error('Feishu appId and appSecret are required.');
  return new Lark.Client({
    appId,
    appSecret,
    domain: resolveLarkDomain(config?.feishu?.domain),
    disableTokenCache: false,
    logger: createStderrLogger('lark-api'),
    loggerLevel: quiet ? Lark.LoggerLevel.warn : Lark.LoggerLevel.info,
  });
}

export function assertLarkOk(res, action) {
  if (res && typeof res.code === 'number' && res.code !== 0) {
    throw new Error(`Feishu ${action} failed (code=${res.code}): ${res.msg || 'unknown error'}`);
  }
}

export function unwrapLarkError(err, action) {
  const apiMsg = err?.response?.data?.msg || err?.response?.data?.error?.message || '';
  if (apiMsg) return new Error(`Feishu ${action} failed (code=${err?.response?.data?.code ?? '?'}): ${apiMsg}`);
  return err instanceof Error ? err : new Error(String(err));
}

async function withLarkRetry(action, callFn) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await callFn();
      const resCode = Number(res?.code);
      if ((resCode === 230020 || resCode === 429) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      assertLarkOk(res, action);
      return res;
    } catch (err) {
      const code = Number(err?.response?.data?.code ?? err?.code);
      if ((code === 230020 || code === 429 || Number(err?.response?.status) === 429) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      throw err;
    }
  }
}

async function sendMsg(client, action, { messageId = '', receiveId = '', receiveIdType = 'open_id', msgType, content, replyInThread = false, retry = false }) {
  const invoke = () => messageId
    ? client.im.v1.message.reply({
        path: { message_id: messageId },
        data: { msg_type: msgType, content: JSON.stringify(content), ...(replyInThread ? { reply_in_thread: true } : {}) },
      })
    : client.im.v1.message.create({
        data: { receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content) },
        params: { receive_id_type: receiveIdType },
      });
  const res = retry ? await withLarkRetry(action, invoke) : await invoke();
  if (!retry) assertLarkOk(res, action);
  return res?.data?.message_id || '';
}

export const sendCard = (client, { receiveId, receiveIdType = 'open_id', card }) =>
  sendMsg(client, 'sendCard', { receiveId, receiveIdType, msgType: 'interactive', content: card, retry: true });

export const sendText = (client, { receiveId, receiveIdType = 'open_id', text }) =>
  sendMsg(client, 'sendText', { receiveId, receiveIdType, msgType: 'text', content: { text: String(text || '') } });

export const replyText = (client, { messageId, text, replyInThread = false }) =>
  sendMsg(client, 'replyText', { messageId, msgType: 'text', content: { text: String(text || '') }, replyInThread });

export const replyCard = (client, { messageId, card, replyInThread = false }) =>
  sendMsg(client, 'replyCard', {
    messageId,
    msgType: 'interactive',
    content: replyInThread && messageId ? stampCardThreadRoot(card, messageId) : card,
    replyInThread,
    retry: true,
  });

export async function patchCard(client, { messageId, card }) {
  await withLarkRetry('patchCard', () =>
    client.im.v1.message.patch({ path: { message_id: messageId }, data: { content: JSON.stringify(card) } }),
  );
}

export async function deliverFinalCard(
  client,
  { replyMessageId = '', replyTargetMessageId = '', replyInThread = false, chatId = '', receiveId = '', receiveIdType = 'chat_id', title, template, markdown, footer = '', buttonRows = [] },
) {
  const chunks = splitMarkdownChunks(sanitizeForFeishuMarkdown(markdown), 7000, { maxUtf8Bytes: 22_000 });
  const targetId = chatId || receiveId;
  const targetType = chatId ? 'chat_id' : receiveIdType;
  const sentIds = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const isLast = i === chunks.length - 1;
    const rawCard = buildCard({
      title: chunks.length > 1 ? `${title} (${i + 1}/${chunks.length})` : title,
      template,
      markdown: chunks[i],
      footer: isLast ? footer : '',
      buttonRows: isLast ? buttonRows : [],
    });
    const card = replyInThread && replyTargetMessageId ? stampCardThreadRoot(rawCard, replyTargetMessageId) : rawCard;
    if (i === 0 && replyMessageId) {
      try {
        await patchCard(client, { messageId: replyMessageId, card });
        sentIds.push(replyMessageId);
        continue;
      } catch { /* fallback to sending a new card */ }
    }
    const msgId = replyInThread && replyTargetMessageId
      ? await replyCard(client, { messageId: replyTargetMessageId, card, replyInThread: true })
      : targetId ? await sendCard(client, { receiveId: targetId, receiveIdType: targetType, card }) : '';
    if (msgId) sentIds.push(msgId);
  }
  return sentIds;
}

function assertSafeLocalFile(filePath, maxBytes, label) {
  if (isSensitiveFilePath(filePath)) {
    throw new Error(`出于隐私与安全保护，拒绝外发敏感文件：${path.basename(String(filePath || ''))}`);
  }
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
  const fileName = path.basename(filePath);
  const fileType = isImg ? '' : resolveFeishuFileType(filePath);
  let upRes;
  try {
    upRes = isImg
      ? await client.im.v1.image.create({ data: { image_type: 'message', image: fs.createReadStream(filePath) } })
      : await client.im.v1.file.create({ data: { file_type: fileType, file_name: fileName, file: fs.createReadStream(filePath) } });
  } catch (err) {
    throw unwrapLarkError(err, isImg ? 'uploadImage' : 'uploadFile');
  }
  assertLarkOk(upRes, isImg ? 'uploadImage' : 'uploadFile');
  const key = isImg ? (upRes?.data?.image_key || upRes?.image_key || '') : (upRes?.data?.file_key || upRes?.file_key || '');
  if (!key) throw new Error(`Feishu ${isImg ? 'uploadImage' : 'uploadFile'} returned empty ${isImg ? 'image_key' : 'file_key'}`);
  let messageId;
  try {
    messageId = await sendMsg(client, isImg ? 'sendImage' : 'sendFile', {
      messageId: replyInThread && replyToMessageId ? replyToMessageId : '',
      receiveId,
      receiveIdType,
      msgType: kind,
      content: isImg ? { image_key: key } : { file_key: key },
      replyInThread: Boolean(replyInThread && replyToMessageId),
    });
  } catch (err) {
    throw unwrapLarkError(err, isImg ? 'sendImage' : 'sendFile');
  }
  return isImg
    ? { messageId, imageKey: key, kind: 'image', fileName, sizeBytes: stat.size }
    : { messageId, fileKey: key, fileType, kind: 'file', fileName, sizeBytes: stat.size };
}

export const uploadAndSendImage = (client, opts) => sendUploadedMedia(client, { ...opts, kind: 'image' });
export const uploadAndSendFile = (client, opts) => sendUploadedMedia(client, { ...opts, kind: 'file' });
export const sendLocalMedia = (client, { forceFile = false, ...opts }) =>
  sendUploadedMedia(client, { ...opts, kind: !forceFile && isImageFilePath(opts.filePath) ? 'image' : 'file' });
