import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createMockFeishuClient } from './helpers.mjs';

const { createStreamingCardSession } = await import('../scripts/lib/cardkit-stream.mjs');

describe('cardkit-stream fallback and rate-limit regressions', () => {
  it('prioritizes first text over same-batch tool status without dropping the latest status', async () => {
    const { client, calls } = createMockFeishuClient();
    const session = await createStreamingCardSession(client, { messageId: 'om_batch', minWriteIntervalMs: 10 });
    session.updateStatus('starting');
    session.updateStatus('running');
    session.updateStream('first text');
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(calls.cardkitElements.map(e => [e.elementId, e.content]), [
      ['md_stream', 'first text'],
      ['md_status', 'running'],
    ]);
    await session.finish({ title: 'done', markdown: 'first text' });
  });

  it('completes CardKit streaming happy path and splits multi-chunk replies', async () => {
    const { client, calls } = createMockFeishuClient();
    const session = await createStreamingCardSession(client, {
      messageId: 'om_u1',
      chatId: 'oc_stream_1',
      openId: 'ou_test_owner',
      initialStatus: 'init',
      minWriteIntervalMs: 10,
    });

    assert.equal(session.mode, 'cardkit');
    assert.ok(session.cardId);
    assert.ok(session.replyMessageId);

    session.updateStatus('running step');
    await new Promise((r) => setTimeout(r, 25));
    session.updateStream('hello world');
    await new Promise((r) => setTimeout(r, 40));

    const longMarkdown = Array.from({ length: 260 }, (_, i) => `line ${i}: ${'x'.repeat(30)}`).join('\n');
    const sentIds = await session.finish({
      title: '✅ 完成',
      template: 'green',
      markdown: longMarkdown,
      footer: 'done',
      buttonRows: [[{ label: 'OK', value: { cmd: 'panel' } }]],
    });
    assert.ok(Array.isArray(sentIds) && sentIds.length >= 2);

    assert.ok(calls.cardkitElements.length >= 2);
    assert.ok(calls.cardkitSettings.some((s) => s.settings.config.streaming_mode === false));
    assert.equal(calls.cardkitUpdates.length, 1);
    assert.ok(calls.cardkitUpdates[0].card.header.title.content.includes('(1/'));
    assert.ok(calls.repliedCards.length >= 1, 'Extra markdown chunks should be sent as follow-up cards');
  });

  it('switches to long-run card.update when cardElement.content hits rate limit (code 230020) twice', async () => {
    const { client, calls } = createMockFeishuClient({ failCardkitElementTimes: 2 });
    const session = await createStreamingCardSession(client, {
      messageId: 'om_u2',
      chatId: 'oc_stream_2',
      openId: 'ou_test_owner',
      minWriteIntervalMs: 10,
    });

    session.updateStatus('step 1');
    await new Promise((r) => setTimeout(r, 25));
    session.updateStream('stream 1');
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(calls.cardkitSettings.some((s) => s.settings.config.streaming_mode === false));
    assert.ok(calls.cardkitUpdates.length >= 1, 'Should switch to card.update after 2 element failures');

    await session.finish({
      title: '✅ 恢复完成',
      template: 'green',
      markdown: 'ok',
    });
  });

  it('falls back to deliverFinalCard (patchCard) when cardkit.update fails in finish() (code 300308)', async () => {
    const { client, calls } = createMockFeishuClient({ failCardkitFinalUpdate: true });
    const session = await createStreamingCardSession(client, {
      messageId: 'om_u3',
      chatId: 'oc_stream_3',
      openId: 'ou_test_owner',
    });

    await session.finish({
      title: '✅ 兜底送达',
      template: 'green',
      markdown: 'final fallback payload',
    });

    assert.equal(calls.cardkitUpdates.length, 0);
    assert.equal(calls.patchedCards.length, 1);
    assert.ok(JSON.stringify(calls.patchedCards[0].card).includes('final fallback payload'));
  });

  it('falls back cleanly to patch mode when cardkit.create fails', async () => {
    const { client, calls } = createMockFeishuClient({ failCardkitCreate: true });
    const session = await createStreamingCardSession(client, {
      messageId: 'om_u4',
      chatId: 'oc_stream_4',
      openId: 'ou_test_owner',
    });

    assert.equal(session.mode, 'patch');
    assert.equal(calls.repliedCards.length, 1);

    session.updateStatus('working');
    await session.finish({
      title: '✅ Patch 完成',
      template: 'green',
      markdown: 'patch mode ok',
    });

    assert.ok(calls.patchedCards.length >= 1);
    assert.ok(JSON.stringify(calls.patchedCards.at(-1).card).includes('patch mode ok'));
  });

  it('retries transient TLS disconnect once on cardElement.content without prematurely closing streaming', async () => {
    const { client, calls } = createMockFeishuClient();
    let tlsFailOnce = true;
    const origContent = client.cardkit.v1.cardElement.content;
    client.cardkit.v1.cardElement.content = async (payload) => {
      if (tlsFailOnce) {
        tlsFailOnce = false;
        throw new Error('Client network socket disconnected before secure TLS connection was established');
      }
      return origContent(payload);
    };

    const session = await createStreamingCardSession(client, {
      messageId: 'om_u5',
      chatId: 'oc_stream_5',
      openId: 'ou_test_owner',
      minWriteIntervalMs: 10,
    });

    session.updateStream('recovered after TLS blip');
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(calls.cardkitSettings.length, 0, 'Streaming mode must remain open after transient TLS retry succeeds');
    assert.ok(calls.cardkitElements.some((e) => String(e.content || '').includes('recovered after TLS blip')));

    await session.finish({ title: '✅ TLS 恢复', template: 'green', markdown: 'ok' });
  });

  it('falls back to patchCard when longRunUpdate hits Feishu code 300308', async () => {
    const { client, calls } = createMockFeishuClient({ failCardkitElementTimes: 2 });
    const origUpdate = client.cardkit.v1.card.update;
    let updateAttempts = 0;
    client.cardkit.v1.card.update = async (payload) => {
      updateAttempts += 1;
      if (updateAttempts === 1) {
        return { code: 300308, msg: 'Server Internal Error' };
      }
      return origUpdate(payload);
    };

    const session = await createStreamingCardSession(client, {
      messageId: 'om_u6',
      chatId: 'oc_stream_6',
      openId: 'ou_test_owner',
      minWriteIntervalMs: 10,
    });

    session.updateStatus('step 1');
    await new Promise((r) => setTimeout(r, 25));
    session.updateStream('trigger longRunUpdate');
    await new Promise((r) => setTimeout(r, 90));

    assert.equal(updateAttempts, 1);
    assert.ok(calls.patchedCards.length >= 1, 'longRunUpdate code=300308 should fall back to patchCard');

    await session.finish({ title: '✅ 300308 兜底', template: 'green', markdown: 'done' });
  });
});
