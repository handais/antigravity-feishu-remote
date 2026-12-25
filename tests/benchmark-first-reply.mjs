import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockFeishuClient, createTestEnv, seedDefaultTestConfig } from './helpers.mjs';

const env = createTestEnv('feishu-first-reply-');
const config = seedDefaultTestConfig(env.workDir, { agy: { engine: 'acp' } });
const { createTaskRunner } = await import('../scripts/lib/task-runner.mjs');

// Simulate an ACP batch with a tool event followed immediately by the first text.
async function measure(i) {
  const { client } = createMockFeishuClient();
  const { message } = client.im.v1;
  const { cardElement } = client.cardkit.v1;
  const { reply } = message, { content } = cardElement;
  let initial, firstText;
  message.reply = async req => {
    const result = await reply(req);
    initial ??= performance.now();
    return result;
  };
  cardElement.content = async req => {
    if (req.path.element_id === 'md_stream') firstText ??= performance.now();
    return content(req);
  };
  const acpClient = {
    async runTurn({ onEvent }) {
      onEvent({ kind: 'tool_start', toolName: 'read_file', stepIndex: 1 });
      onEvent({ kind: 'text_delta', textDelta: 'Hello', stepIndex: 2 });
      await delay(500);
      return { response: 'Hello', toolsUsed: ['read_file'], exitCode: 0 };
    },
  };
  const runner = createTaskRunner({ client, acpClient, activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map() });
  const start = performance.now();
  await runner.executePrompt({ text: 'hello', chatId: 'oc_' + i, messageId: 'om_' + i, openId: 'ou_test_owner', config });
  assert.ok(initial >= start && firstText >= initial);
  return { initialCardMs: initial - start, firstTextMs: firstText - start };
}

try {
  await measure('warmup');
  const samples = [];
  for (let i = 0; i < 9; i++) samples.push(await measure(i));
  for (const key of ['initialCardMs', 'firstTextMs']) {
    console.log(key, samples.map(s => s[key]).sort((a, b) => a - b)[4].toFixed(3));
  }
} finally {
  env.cleanup();
}
