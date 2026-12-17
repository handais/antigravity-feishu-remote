import crypto from 'node:crypto';
import {
  assertLarkOk, buildButtonRowElement, buildCard, deliverFinalCard, patchCard,
  replyCard, sanitizeForFeishuMarkdown, sendCard, splitMarkdownChunks,
  stampCardThreadRoot, unwrapLarkError,
} from './feishu-api.mjs';
import { safeSliceUtf16 } from './io-utils.mjs';

export async function addMessageReaction(client, { messageId, emojiType = 'Typing' }) {
  if (!messageId || !emojiType || !client?.im?.v1?.messageReaction?.create) return '';
  try {
    const res = await client.im.v1.messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emojiType } } });
    if (res && typeof res.code === 'number' && res.code !== 0) {
      console.error(`[feishu-remote] addMessageReaction(${emojiType}) code=${res.code}: ${res.msg || ''}`);
      return '';
    }
    return res?.data?.reaction_id || '';
  } catch (err) {
    console.error(`[feishu-remote] addMessageReaction(${emojiType}) error:`, err?.message || err);
    return '';
  }
}

export async function removeMessageReaction(client, { messageId, reactionId }) {
  if (!messageId || !reactionId || !client?.im?.v1?.messageReaction?.delete) return;
  try { await client.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } }); } catch {}
}

const buildStreamingActionButtons = (stopButton = true, extraButtons = []) =>
  [...(stopButton ? [{ label: '🛑 立即中止', type: 'danger', value: { cmd: 'stop' } }] : []), ...(Array.isArray(extraButtons) ? extraButtons : [])].slice(0, 4);

export function buildStreamingCardJson({
  title = '⏳ Antigravity 处理中...', template = 'blue', initialStatus = '',
  initialStream = '_正在等待模型响应..._', footer = '', stopButton = true,
  extraButtons = [], statusElementId = 'md_status', streamElementId = 'md_stream',
} = {}) {
  const actionButtons = buildStreamingActionButtons(stopButton, extraButtons);
  const elements = [
    { tag: 'markdown', element_id: statusElementId, content: initialStatus || ' ' },
    { tag: 'markdown', element_id: streamElementId, content: initialStream || ' ' },
    ...(actionButtons.length > 0 ? [buildButtonRowElement(actionButtons)] : []),
    ...(footer ? [{ tag: 'markdown', content: `<font color='grey'>${String(footer).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</font>`, text_size: 'notation' }] : []),
  ];
  return {
    schema: '2.0',
    config: {
      wide_screen_mode: true, update_multi: true, streaming_mode: true, summary: { content: title },
      streaming_config: { print_frequency_ms: { default: 50, android: 50, ios: 50, pc: 50 }, print_step: { default: 2, android: 2, ios: 2, pc: 2 }, print_strategy: 'fast' },
    },
    header: { template, title: { tag: 'plain_text', content: title } },
    body: { elements },
  };
}

export function clampMarkdownTail(text, maxChars = 6500, maxBytes = 20_000) {
  const raw = String(text || '');
  const charCap = Math.max(16, Number(maxChars) || 6500);
  const byteCap = Math.max(64, Number(maxBytes) || 20_000);
  const preSliced = raw.length > charCap + 256 ? safeSliceUtf16(raw, raw.length - (charCap + 256)) : raw;
  let out = sanitizeForFeishuMarkdown(preSliced);
  if (!out) return ' ';
  let truncated = raw.length > preSliced.length;
  if (out.length + (truncated ? 3 : 0) > charCap) {
    out = safeSliceUtf16(out, out.length - (charCap - 3));
    truncated = true;
  }
  if (out.length * 3 + (truncated ? 3 : 0) > byteCap) {
    while (out.length > 4 && Buffer.byteLength(out, 'utf8') + (truncated ? 3 : 0) > byteCap) {
      const over = Buffer.byteLength(out, 'utf8') + 3 - byteCap;
      const cut = Math.max(1, Math.ceil(over / 3));
      out = safeSliceUtf16(out, cut);
      truncated = true;
    }
  }
  if (truncated && out.length > charCap - 3) {
    out = safeSliceUtf16(out, out.length - (charCap - 3));
  }
  return truncated ? `...${out}` : out;
}

function createThrottledFlusher(intervalMs, fn) {
  let dirty = false, lastAt = 0, timer = null;
  const flush = () => {
    if (!dirty) return;
    const elapsed = Date.now() - lastAt;
    if (elapsed < intervalMs) {
      if (!timer) { timer = setTimeout(() => { timer = null; flush(); }, intervalMs - elapsed); timer.unref?.(); }
      return;
    }
    dirty = false; lastAt = Date.now(); fn();
  };
  return {
    markDirty() { dirty = true; flush(); },
    clear() { dirty = false; if (timer) { clearTimeout(timer); timer = null; } },
  };
}

export async function createStreamingCardSession(client, {
  messageId = '', replyTargetMessageId = '', replyInThread = false, chatId = '', openId = '',
  title = '⏳ Antigravity 正在处理...', template = 'blue', initialStatus = '',
  initialStream = '_已接收指令，正在启动处理..._', footer = '点下方按钮或发送 /stop 可中止',
  stopButton = true, extraButtons = [], minWriteIntervalMs = 350,
} = {}) {
  const STATUS_ID = 'md_status', STREAM_ID = 'md_stream';
  const actionButtons = buildStreamingActionButtons(stopButton, extraButtons);
  const actionRows = actionButtons.length > 0 ? [actionButtons] : [];
  const effectiveReplyTarget = replyTargetMessageId || messageId;
  const withThread = (card, root = effectiveReplyTarget, inThread = replyInThread) => (inThread && root ? stampCardThreadRoot(card, root) : card);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let mode = 'patch', cardId = '', replyMessageId = '';

  const canUseCardKit = Boolean(client?.cardkit?.v1?.card?.create && client?.cardkit?.v1?.cardElement?.content && client?.cardkit?.v1?.card?.update && client?.cardkit?.v1?.card?.settings);
  if (canUseCardKit) {
    try {
      const cardJson = withThread(buildStreamingCardJson({ title, template, initialStatus, initialStream, footer, stopButton, extraButtons }));
      const createRes = await client.cardkit.v1.card.create({ data: { type: 'card_json', data: JSON.stringify(cardJson) } });
      assertLarkOk(createRes, 'cardkit.create');
      const createdCardId = createRes?.data?.card_id || '';
      if (!createdCardId) throw new Error('Feishu cardkit.create returned empty card_id');
      const contentPayload = JSON.stringify({ type: 'card', data: { card_id: createdCardId } });
      const sendRes = effectiveReplyTarget
        ? await client.im.v1.message.reply({ path: { message_id: effectiveReplyTarget }, data: { msg_type: 'interactive', content: contentPayload, ...(replyInThread ? { reply_in_thread: true } : {}) } })
        : (chatId || openId)
          ? await client.im.v1.message.create({ params: { receive_id_type: chatId ? 'chat_id' : 'open_id' }, data: { receive_id: chatId || openId, msg_type: 'interactive', content: contentPayload } })
          : (() => { throw new Error('Missing target for CardKit initial message'); })();
      assertLarkOk(sendRes, 'cardkit.send');
      cardId = createdCardId;
      replyMessageId = sendRes?.data?.message_id || '';
      mode = 'cardkit';
    } catch (err) {
      console.error('[feishu-remote] CardKit init failed, falling back to patchCard:', unwrapLarkError(err, 'cardkitInit').message);
    }
  }

  if (mode !== 'cardkit') {
    const initialCard = buildCard({ title, template, markdown: [initialStatus, initialStream].filter(Boolean).join('\n\n---\n\n') || ' ', footer, buttonRows: actionRows });
    try {
      replyMessageId = effectiveReplyTarget
        ? await replyCard(client, { messageId: effectiveReplyTarget, card: initialCard, replyInThread })
        : (chatId || openId) ? await sendCard(client, { receiveId: chatId || openId, receiveIdType: chatId ? 'chat_id' : 'open_id', card: initialCard }) : '';
    } catch (err) {
      console.error('[feishu-remote] Failed to send fallback initial card:', err?.message || err);
    }
  }

  const CARDKIT_STREAM_MAX_MS = 560_000, MIN_WRITE_MS = Math.max(0, Number(minWriteIntervalMs ?? 350)), streamStartedAt = Date.now();
  let closed = false, streamingActive = true, streamingClosedOnServer = false, streamErrorCount = 0, sequence = 0;
  let queue = Promise.resolve(), currentStatus = initialStatus || '', currentStream = initialStream || '';
  let statusDirty = false, streamDirty = false, lastFlushedEl = '', elementTimer = null, lastScheduledAt = 0, lastActualWriteAt = 0, finishPromise = null;

  const enqueueOp = (fn) => { const next = queue.then(fn); queue = next.catch(() => {}); return next; };
  const closeStreamingSettings = async (summaryText) => {
    if (!cardId || streamingClosedOnServer) return false;
    try {
      assertLarkOk(
        await client.cardkit.v1.card.settings({ path: { card_id: cardId }, data: { settings: JSON.stringify({ config: { wide_screen_mode: true, streaming_mode: false, update_multi: true, summary: { content: summaryText } } }), sequence: ++sequence, uuid: crypto.randomUUID() } }),
        'cardkit.settings',
      );
      streamingClosedOnServer = true; return true;
    } catch { return false; }
  };
  const combinedBody = (maxStreamLen) => [currentStatus, currentStream.trim() ? clampMarkdownTail(currentStream, maxStreamLen) : ''].filter((s) => s && s.trim()).join('\n\n---\n\n') || ' ';

  const cardFlush = (label, nextTitle) => enqueueOp(async () => {
    if (closed) return;
    const card = withThread(buildCard({ title: nextTitle, template, markdown: combinedBody(2600), footer, buttonRows: actionRows }));
    try {
      if (label === 'longRunUpdate') {
        if (mode !== 'cardkit' || !cardId) return;
        assertLarkOk(await client.cardkit.v1.card.update({ path: { card_id: cardId }, data: { card: { type: 'card_json', data: JSON.stringify(card) }, sequence: ++sequence, uuid: crypto.randomUUID() } }), 'cardkit.longRunUpdate');
      } else if (replyMessageId) {
        await patchCard(client, { messageId: replyMessageId, card });
      }
    } catch (err) {
      console.error(`[feishu-remote] ${label} error:`, label === 'longRunUpdate' ? unwrapLarkError(err, 'cardkit.longRunUpdate').message : (err?.message || err));
    }
  });
  const longRunFlusher = createThrottledFlusher(3000, () => cardFlush('longRunUpdate', '⏳ Antigravity 持续执行中...'));
  const patchFlusher = createThrottledFlusher(1200, () => cardFlush('patchCard', '⏳ Antigravity 执行中...'));

  const switchToLongRunUpdates = () => {
    if (closed || mode !== 'cardkit' || !streamingActive) return;
    streamingActive = false; statusDirty = false; streamDirty = false;
    if (elementTimer) { clearTimeout(elementTimer); elementTimer = null; }
    enqueueOp(async () => { if (!closed) await closeStreamingSettings('⏳ Antigravity 持续执行中...'); });
    longRunFlusher.markDirty();
  };

  const pendingElementWrites = { [STATUS_ID]: false, [STREAM_ID]: false };
  const pushElementContent = (elementId) => {
    if (pendingElementWrites[elementId]) return Promise.resolve();
    pendingElementWrites[elementId] = true;
    return enqueueOp(async () => {
      pendingElementWrites[elementId] = false;
      if (closed || mode !== 'cardkit' || !cardId || !streamingActive) return;
      const waitMs = MIN_WRITE_MS - (Date.now() - lastActualWriteAt);
      if (waitMs > 0) await sleep(waitMs);
      lastActualWriteAt = Date.now();
      if (closed || mode !== 'cardkit' || !cardId || !streamingActive) return;
      const content = elementId === STREAM_ID
        ? clampMarkdownTail(currentStream || ' ', 6500)
        : sanitizeForFeishuMarkdown(currentStatus || ' ');
      try {
        assertLarkOk(await client.cardkit.v1.cardElement.content({ path: { card_id: cardId, element_id: elementId }, data: { content: content || ' ', sequence: ++sequence, uuid: crypto.randomUUID() } }), `cardElement.content(${elementId})`);
        streamErrorCount = 0;
      } catch (err) {
        streamErrorCount += 1;
        console.error(`[feishu-remote] cardElement.content(${elementId}) error:`, unwrapLarkError(err, 'cardElement').message);
        if (streamingActive && streamErrorCount >= 2) switchToLongRunUpdates();
      }
    });
  };

  // Fair alternating scheduler so high-frequency status updates never starve md_stream
  const flushCardKitElements = () => {
    if (closed || mode !== 'cardkit' || (!statusDirty && !streamDirty)) return;
    if (!streamingActive || Date.now() - streamStartedAt >= CARDKIT_STREAM_MAX_MS) { switchToLongRunUpdates(); return; }
    const elapsed = Date.now() - Math.max(lastScheduledAt, lastActualWriteAt);
    if (elapsed < MIN_WRITE_MS) {
      if (!elementTimer) { elementTimer = setTimeout(() => { elementTimer = null; flushCardKitElements(); }, MIN_WRITE_MS - elapsed); elementTimer.unref?.(); }
      return;
    }
    const pickStream = streamDirty && (!statusDirty || lastFlushedEl === STATUS_ID);
    lastScheduledAt = Date.now();
    if (pickStream) {
      streamDirty = false; lastFlushedEl = STREAM_ID;
      void pushElementContent(STREAM_ID);
    } else {
      statusDirty = false; lastFlushedEl = STATUS_ID;
      void pushElementContent(STATUS_ID);
    }
    if ((statusDirty || streamDirty) && !elementTimer) {
      elementTimer = setTimeout(() => { elementTimer = null; flushCardKitElements(); }, Math.max(1, MIN_WRITE_MS));
      elementTimer.unref?.();
    }
  };

  const scheduleUpdate = (isStream) => {
    if (closed) return;
    if (mode !== 'cardkit') { patchFlusher.markDirty(); return; }
    if (!streamingActive) { longRunFlusher.markDirty(); return; }
    if (isStream) streamDirty = true; else statusDirty = true;
    flushCardKitElements();
  };

  return {
    get mode() { return mode; },
    get cardId() { return cardId; },
    get replyMessageId() { return replyMessageId; },
    updateStatus(markdown) { currentStatus = String(markdown || ''); scheduleUpdate(false); },
    updateStream(markdown) { currentStream = String(markdown || ''); scheduleUpdate(true); },
    finish(opts = {}) {
      if (finishPromise) return finishPromise;
      finishPromise = (async () => {
        const {
          title: finalTitle, template: finalTemplate = 'green', markdown, footer: finalFooter = '', buttonRows = [],
          chatId: targetChatId = chatId, openId: targetOpenId = openId,
          replyTargetMessageId: finalReplyTarget = effectiveReplyTarget, replyInThread: finalReplyInThread = replyInThread,
        } = opts;
        closed = true; streamingActive = false; statusDirty = false; streamDirty = false;
        if (elementTimer) { clearTimeout(elementTimer); elementTimer = null; }
        longRunFlusher.clear(); patchFlusher.clear();
        await queue;

        const chunks = splitMarkdownChunks(sanitizeForFeishuMarkdown(markdown), 7000, { maxUtf8Bytes: 22_000 });
        const targetId = targetChatId || targetOpenId, targetType = targetChatId ? 'chat_id' : 'open_id', sentMessageIds = [];
        if (mode === 'cardkit' && cardId) {
          const part0Title = chunks.length > 1 ? `${finalTitle} (1/${chunks.length})` : finalTitle;
          const finalCard0 = withThread(buildCard({ title: part0Title, template: finalTemplate, markdown: chunks[0], footer: chunks.length === 1 ? finalFooter : '', buttonRows: chunks.length === 1 ? buttonRows : [] }), finalReplyTarget, finalReplyInThread);
          if (!streamingClosedOnServer && await closeStreamingSettings(part0Title)) await sleep(250);
          let updatedOk = false;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const updRes = await client.cardkit.v1.card.update({ path: { card_id: cardId }, data: { card: { type: 'card_json', data: JSON.stringify(finalCard0) }, sequence: ++sequence, uuid: crypto.randomUUID() } });
              const resCode = Number(updRes?.code);
              if ((resCode === 230020 || resCode === 429) && attempt === 0) { await sleep(400); continue; }
              assertLarkOk(updRes, 'cardkit.update');
              updatedOk = true;
              break;
            } catch (err) {
              const errCode = Number(err?.response?.data?.code ?? err?.code ?? err?.response?.status);
              if ((errCode === 230020 || errCode === 429) && attempt === 0) { await sleep(400); continue; }
              console.error('[feishu-remote] cardkit final update failed, falling back to deliverFinalCard:', unwrapLarkError(err, 'cardkit.update').message);
              await sleep(350);
              break;
            }
          }
          if (updatedOk) {
            if (replyMessageId) sentMessageIds.push(replyMessageId);
            for (let i = 1; i < chunks.length; i += 1) {
              if (!targetId && !(finalReplyInThread && finalReplyTarget)) break;
              const isLast = i === chunks.length - 1;
              const extraCard = buildCard({ title: `${finalTitle} (${i + 1}/${chunks.length})`, template: finalTemplate, markdown: chunks[i], footer: isLast ? finalFooter : '', buttonRows: isLast ? buttonRows : [] });
              const extraId = finalReplyInThread && finalReplyTarget
                ? await replyCard(client, { messageId: finalReplyTarget, card: extraCard, replyInThread: true })
                : await sendCard(client, { receiveId: targetId, receiveIdType: targetType, card: extraCard });
              if (extraId) sentMessageIds.push(extraId);
            }
            return sentMessageIds;
          }
        }
        const fallbackIds = await deliverFinalCard(client, { replyMessageId, replyTargetMessageId: finalReplyTarget, replyInThread: finalReplyInThread, chatId: targetChatId, receiveId: targetOpenId, receiveIdType: 'open_id', title: finalTitle, template: finalTemplate, markdown, footer: finalFooter, buttonRows });
        return Array.isArray(fallbackIds) ? fallbackIds : [];
      })();
      return finishPromise;
    },
  };
}
