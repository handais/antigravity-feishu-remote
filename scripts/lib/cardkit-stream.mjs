import crypto from 'node:crypto';
import {
  assertLarkOk, buildButtonRowElement, buildCard, deliverFinalCard, isTransientNetworkError, patchCard,
  replyCard, sanitizeForFeishuMarkdown, sendCard, splitMarkdownChunks, stampCardThreadRoot, unwrapLarkError, withLarkRetry,
} from './feishu-api.mjs';
import { safeSliceUtf16 } from './io-utils.mjs';

export async function addMessageReaction(client, { messageId, emojiType = 'Typing' }) {
  if (!messageId || !emojiType || !client?.im?.v1?.messageReaction?.create) return '';
  try {
    const res = await client.im.v1.messageReaction.create({ path: { message_id: messageId }, data: { reaction_type: { emoji_type: emojiType } } });
    if (res && typeof res.code === 'number' && res.code !== 0) { console.error(`[feishu-remote] addMessageReaction(${emojiType}) code=${res.code}: ${res.msg || ''}`); return ''; }
    return res?.data?.reaction_id || '';
  } catch (err) { console.error(`[feishu-remote] addMessageReaction(${emojiType}) error:`, err?.message || err); return ''; }
}
export async function removeMessageReaction(client, { messageId, reactionId }) {
  if (messageId && reactionId && client?.im?.v1?.messageReaction?.delete) try { await client.im.v1.messageReaction.delete({ path: { message_id: messageId, reaction_id: reactionId } }); } catch {}
}

const buildStreamBtns = (stopButton = true, extra = []) => [...(stopButton ? [{ label: '🛑 立即中止', type: 'danger', value: { cmd: 'stop' } }] : []), ...(Array.isArray(extra) ? extra : [])].slice(0, 4);

export function buildStreamingCardJson({ title = '⏳ Antigravity 处理中...', template = 'blue', initialStatus = '', initialStream = '_正在等待模型响应..._', footer = '', stopButton = true, extraButtons = [], statusElementId = 'md_status', streamElementId = 'md_stream' } = {}) {
  const btns = buildStreamBtns(stopButton, extraButtons);
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, update_multi: true, streaming_mode: true, summary: { content: title }, streaming_config: { print_frequency_ms: { default: 50, android: 50, ios: 50, pc: 50 }, print_step: { default: 2, android: 2, ios: 2, pc: 2 }, print_strategy: 'fast' } },
    header: { template, title: { tag: 'plain_text', content: title } },
    body: { elements: [{ tag: 'markdown', element_id: statusElementId, content: initialStatus || ' ' }, { tag: 'markdown', element_id: streamElementId, content: initialStream || ' ' }, ...(btns.length ? [buildButtonRowElement(btns)] : []), ...(footer ? [{ tag: 'markdown', content: `<font color='grey'>${String(footer).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</font>`, text_size: 'notation' }] : [])] },
  };
}

export function clampMarkdownTail(text, maxChars = 6500, maxBytes = 20_000) {
  const raw = String(text || ''), cCap = Math.max(16, Number(maxChars) || 6500), bCap = Math.max(64, Number(maxBytes) || 20_000);
  const pre = raw.length > cCap + 256 ? safeSliceUtf16(raw, raw.length - (cCap + 256)) : raw;
  let out = sanitizeForFeishuMarkdown(pre), trunc = raw.length > pre.length;
  if (!out) return ' ';
  if (out.length + (trunc ? 3 : 0) > cCap) { out = safeSliceUtf16(out, out.length - (cCap - 3)); trunc = true; }
  if (out.length * 3 + (trunc ? 3 : 0) > bCap) {
    while (out.length > 4) { const cb = Buffer.byteLength(out, 'utf8'); if (cb + (trunc ? 3 : 0) <= bCap) break; out = safeSliceUtf16(out, Math.max(1, Math.ceil((cb + 3 - bCap) / 3))); trunc = true; }
  }
  if (trunc && out.length > cCap - 3) out = safeSliceUtf16(out, out.length - (cCap - 3));
  return trunc ? `...${out}` : out;
}

function createThrottledFlusher(intervalMs, fn) {
  let dirty = false, lastAt = 0, timer = null;
  const flush = () => { if (!dirty) return; const el = Date.now() - lastAt; if (el < intervalMs) { if (!timer) { timer = setTimeout(() => { timer = null; flush(); }, intervalMs - el); timer.unref?.(); } return; } dirty = false; lastAt = Date.now(); fn(); };
  return { markDirty() { dirty = true; flush(); }, clear() { dirty = false; if (timer) { clearTimeout(timer); timer = null; } } };
}

export async function createStreamingCardSession(client, { messageId = '', replyTargetMessageId = '', replyInThread = false, chatId = '', openId = '', title = '⏳ Antigravity 正在处理...', template = 'blue', initialStatus = '', initialStream = '_已接收指令，正在启动处理..._', footer = '点下方按钮或发送 /stop 可中止', stopButton = true, extraButtons = [], minWriteIntervalMs = 350 } = {}) {
  const STATUS_ID = 'md_status', STREAM_ID = 'md_stream', actionBtns = buildStreamBtns(stopButton, extraButtons), actionRows = actionBtns.length ? [actionBtns] : [];
  const replyTarget = replyTargetMessageId || messageId, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const withThread = (card, root = replyTarget, inThread = replyInThread) => (inThread && root ? stampCardThreadRoot(card, root) : card);
  let mode = 'patch', cardId = '', replyMessageId = '';

  if (client?.cardkit?.v1?.card?.create && client?.cardkit?.v1?.cardElement?.content && client?.cardkit?.v1?.card?.update && client?.cardkit?.v1?.card?.settings) {
    try {
      const cardJson = withThread(buildStreamingCardJson({ title, template, initialStatus, initialStream, footer, stopButton, extraButtons }));
      const cRes = await client.cardkit.v1.card.create({ data: { type: 'card_json', data: JSON.stringify(cardJson) } }); assertLarkOk(cRes, 'cardkit.create');
      const createdId = cRes?.data?.card_id || ''; if (!createdId) throw new Error('Feishu cardkit.create returned empty card_id');
      const content = JSON.stringify({ type: 'card', data: { card_id: createdId } });
      const sRes = replyTarget ? await client.im.v1.message.reply({ path: { message_id: replyTarget }, data: { msg_type: 'interactive', content, ...(replyInThread ? { reply_in_thread: true } : {}) } })
        : (chatId || openId) ? await client.im.v1.message.create({ params: { receive_id_type: chatId ? 'chat_id' : 'open_id' }, data: { receive_id: chatId || openId, msg_type: 'interactive', content } })
        : (() => { throw new Error('Missing target for CardKit initial message'); })();
      assertLarkOk(sRes, 'cardkit.send'); cardId = createdId; replyMessageId = sRes?.data?.message_id || ''; mode = 'cardkit';
    } catch (err) { console.error('[feishu-remote] CardKit init failed, falling back to patchCard:', unwrapLarkError(err, 'cardkitInit').message); }
  }
  if (mode !== 'cardkit') {
    const initCard = buildCard({ title, template, markdown: [initialStatus, initialStream].filter(Boolean).join('\n\n---\n\n') || ' ', footer, buttonRows: actionRows });
    try { replyMessageId = replyTarget ? await replyCard(client, { messageId: replyTarget, card: initCard, replyInThread }) : (chatId || openId) ? await sendCard(client, { receiveId: chatId || openId, receiveIdType: chatId ? 'chat_id' : 'open_id', card: initCard }) : ''; }
    catch (err) { console.error('[feishu-remote] Failed to send fallback initial card:', err?.message || err); }
  }

  const STREAM_MAX_MS = 560_000, MIN_WRITE_MS = Math.max(0, Number(minWriteIntervalMs ?? 350)), streamStartedAt = Date.now();
  let closed = false, streamingActive = true, streamingClosed = false, streamErrs = 0, longRunFails = 0, seq = 0, queue = Promise.resolve();
  let currentStatus = initialStatus || '', currentStream = initialStream || '', statusDirty = false, streamDirty = false, lastEl = '', elTimer = null, lastSchedAt = 0, lastWriteAt = 0, finishP = null;
  const enqueue = (fn) => { const n = queue.then(fn); queue = n.catch(() => {}); return n; };

  const closeSettings = async (summary) => {
    if (!cardId || streamingClosed) return false;
    try { assertLarkOk(await client.cardkit.v1.card.settings({ path: { card_id: cardId }, data: { settings: JSON.stringify({ config: { wide_screen_mode: true, streaming_mode: false, update_multi: true, summary: { content: summary } } }), sequence: ++seq, uuid: crypto.randomUUID() } }), 'cardkit.settings'); streamingClosed = true; return true; }
    catch { return false; }
  };

  const cardFlush = (label, nextTitle) => enqueue(async () => {
    if (closed) return;
    const card = withThread(buildCard({ title: nextTitle, template, markdown: [currentStatus, currentStream.trim() ? clampMarkdownTail(currentStream, 2600) : ''].filter((s) => s?.trim()).join('\n\n---\n\n') || ' ', footer, buttonRows: actionRows }));
    try {
      if (label === 'longRunUpdate' && mode === 'cardkit' && cardId) {
        try { assertLarkOk(await client.cardkit.v1.card.update({ path: { card_id: cardId }, data: { card: { type: 'card_json', data: JSON.stringify(card) }, sequence: ++seq, uuid: crypto.randomUUID() } }), 'cardkit.longRunUpdate'); longRunFails = 0; }
        catch (err) {
          const is300308 = unwrapLarkError(err, 'cardkit.longRunUpdate').message.includes('300308') || Number(err?.response?.data?.code) === 300308;
          if ((is300308 || isTransientNetworkError(err)) && replyMessageId) { await patchCard(client, { messageId: replyMessageId, card }); if (is300308 && ++longRunFails >= 2) mode = 'patch'; return; }
          throw err;
        }
      } else if (replyMessageId) await patchCard(client, { messageId: replyMessageId, card });
    } catch (err) { console.error(`[feishu-remote] ${label} error:`, label === 'longRunUpdate' ? unwrapLarkError(err, 'cardkit.longRunUpdate').message : (err?.message || err)); }
  });
  const longRunFlusher = createThrottledFlusher(3000, () => cardFlush('longRunUpdate', '⏳ Antigravity 持续执行中...'));
  const patchFlusher = createThrottledFlusher(1200, () => cardFlush('patchCard', '⏳ Antigravity 执行中...'));

  const switchToLongRun = () => {
    if (closed || mode !== 'cardkit' || !streamingActive) return;
    streamingActive = false; statusDirty = streamDirty = false; if (elTimer) { clearTimeout(elTimer); elTimer = null; }
    enqueue(async () => { if (!closed) await closeSettings('⏳ Antigravity 持续执行中...'); });
    longRunFlusher.markDirty();
  };

  const pendingEl = { [STATUS_ID]: false, [STREAM_ID]: false };
  const pushElement = (elId) => {
    if (pendingEl[elId]) return Promise.resolve();
    pendingEl[elId] = true;
    return enqueue(async () => {
      pendingEl[elId] = false;
      if (closed || mode !== 'cardkit' || !cardId || !streamingActive) return;
      const wait = MIN_WRITE_MS - (Date.now() - lastWriteAt); if (wait > 0) await sleep(wait);
      lastWriteAt = Date.now();
      if (closed || mode !== 'cardkit' || !cardId || !streamingActive) return;
      const content = (elId === STREAM_ID ? clampMarkdownTail(currentStream || ' ', 6500) : sanitizeForFeishuMarkdown(currentStatus || ' ')) || ' ';
      const writeOnce = () => client.cardkit.v1.cardElement.content({ path: { card_id: cardId, element_id: elId }, data: { content, sequence: ++seq, uuid: crypto.randomUUID() } }).then((r) => assertLarkOk(r, `cardElement.content(${elId})`));
      try { await writeOnce(); streamErrs = 0; }
      catch (err) {
        if (isTransientNetworkError(err) && !closed && mode === 'cardkit' && cardId && streamingActive) {
          await sleep(Math.min(350, Math.max(20, MIN_WRITE_MS)));
          if (!closed && mode === 'cardkit' && cardId && streamingActive) { try { await writeOnce(); streamErrs = 0; return; } catch (re) { err = re; } }
        }
        streamErrs += 1; console.error(`[feishu-remote] cardElement.content(${elId}) error:`, unwrapLarkError(err, 'cardElement').message);
        if (streamingActive && streamErrs >= (isTransientNetworkError(err) ? 4 : 2)) switchToLongRun();
      }
    });
  };

  const flushElements = () => {
    if (closed || mode !== 'cardkit' || (!statusDirty && !streamDirty)) return;
    if (!streamingActive || Date.now() - streamStartedAt >= STREAM_MAX_MS) { switchToLongRun(); return; }
    const el = Date.now() - Math.max(lastSchedAt, lastWriteAt);
    if (el < MIN_WRITE_MS) { if (!elTimer) { elTimer = setTimeout(() => { elTimer = null; flushElements(); }, MIN_WRITE_MS - el); elTimer.unref?.(); } return; }
    const pickStream = streamDirty && (!statusDirty || lastEl !== STREAM_ID);
    lastSchedAt = Date.now();
    if (pickStream) { streamDirty = false; lastEl = STREAM_ID; void pushElement(STREAM_ID); } else { statusDirty = false; lastEl = STATUS_ID; void pushElement(STATUS_ID); }
    if ((statusDirty || streamDirty) && !elTimer) { elTimer = setTimeout(() => { elTimer = null; flushElements(); }, Math.max(1, MIN_WRITE_MS)); elTimer.unref?.(); }
  };

  const sched = (isStream) => {
    if (closed) return;
    if (mode !== 'cardkit') return patchFlusher.markDirty();
    if (!streamingActive) return longRunFlusher.markDirty();
    // Let text in the same event batch take the first rate-limited write.
    if (!isStream && !lastEl) {
      if (!statusDirty) queueMicrotask(flushElements);
      statusDirty = true;
      return;
    }
    if (isStream) streamDirty = true;
    else statusDirty = true;
    flushElements();
  };

  return {
    get mode() { return mode; }, get cardId() { return cardId; }, get replyMessageId() { return replyMessageId; },
    updateStatus(md) { currentStatus = String(md || ''); sched(false); },
    updateStream(md) { currentStream = String(md || ''); sched(true); },
    finish(opts = {}) {
      return (finishP ||= (async () => {
        const { title: fTitle, template: fTpl = 'green', markdown, footer: fFooter = '', buttonRows = [], chatId: tChat = chatId, openId: tOpen = openId, replyTargetMessageId: fTarget = replyTarget, replyInThread: fThread = replyInThread } = opts;
        closed = true; streamingActive = statusDirty = streamDirty = false;
        if (elTimer) { clearTimeout(elTimer); elTimer = null; }
        longRunFlusher.clear(); patchFlusher.clear(); await queue;
        const chunks = splitMarkdownChunks(sanitizeForFeishuMarkdown(markdown), 7000, { maxUtf8Bytes: 22_000 }), targetId = tChat || tOpen, targetType = tChat ? 'chat_id' : 'open_id', sentIds = [];
        if (mode === 'cardkit' && cardId) {
          const p0Title = chunks.length > 1 ? `${fTitle} (1/${chunks.length})` : fTitle;
          const card0 = withThread(buildCard({ title: p0Title, template: fTpl, markdown: chunks[0], footer: chunks.length === 1 ? fFooter : '', buttonRows: chunks.length === 1 ? buttonRows : [] }), fTarget, fThread);
          if (!streamingClosed && await closeSettings(p0Title)) await sleep(250);
          let ok = false;
          try { await withLarkRetry('cardkit.update', () => client.cardkit.v1.card.update({ path: { card_id: cardId }, data: { card: { type: 'card_json', data: JSON.stringify(card0) }, sequence: ++seq, uuid: crypto.randomUUID() } }), { retryDelayMs: 400, networkRetryDelayMs: 350 }); ok = true; }
          catch (err) { console.error('[feishu-remote] cardkit final update failed, falling back to deliverFinalCard:', unwrapLarkError(err, 'cardkit.update').message); await sleep(350); }
          if (ok) {
            if (replyMessageId) sentIds.push(replyMessageId);
            for (let i = 1; i < chunks.length; i += 1) {
              if (!targetId && !(fThread && fTarget)) break;
              const isLast = i === chunks.length - 1, ec = buildCard({ title: `${fTitle} (${i + 1}/${chunks.length})`, template: fTpl, markdown: chunks[i], footer: isLast ? fFooter : '', buttonRows: isLast ? buttonRows : [] });
              const eid = fThread && fTarget ? await replyCard(client, { messageId: fTarget, card: ec, replyInThread: true }) : await sendCard(client, { receiveId: targetId, receiveIdType: targetType, card: ec });
              if (eid) sentIds.push(eid);
            }
            return sentIds;
          }
        }
        const fb = await deliverFinalCard(client, { replyMessageId, replyTargetMessageId: fTarget, replyInThread: fThread, chatId: tChat, receiveId: tOpen, receiveIdType: 'open_id', title: fTitle, template: fTpl, markdown, footer: fFooter, buttonRows });
        return Array.isArray(fb) ? fb : [];
      })());
    },
  };
}
