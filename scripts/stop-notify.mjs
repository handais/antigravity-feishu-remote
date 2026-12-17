import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1') {
  process.stdout.write('{}\n');
  process.exit(0);
}

const SKIP_REASONS = new Set(['TERMINAL_STEP_TYPE', 'USER_CANCELED', 'TERMINAL_CUSTOM_HOOK']);
const DEDUP_WINDOW_MS = 15_000;
const DEDUP_RETENTION_MS = 5 * 60_000;

function getSystemIdleSeconds() {
  if (process.env.FEISHU_REMOTE_TEST_IDLE_SECONDS !== undefined) {
    const mockVal = Number(process.env.FEISHU_REMOTE_TEST_IDLE_SECONDS);
    return Number.isFinite(mockVal) && mockVal >= 0 ? Math.floor(mockVal) : null;
  }
  try {
    if (process.platform === 'darwin') {
      const m = execFileSync('ioreg', ['-c', 'IOHIDSystem'], { encoding: 'utf8', timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'] })
        .match(/"?HIDIdleTime"?\s*=\s*(\d+)/);
      if (m) return Math.floor(Number(m[1]) / 1e9);
    } else if (process.platform === 'linux') {
      const ms = Number(execFileSync('xprintidle', [], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
      if (Number.isFinite(ms) && ms >= 0) return Math.floor(ms / 1000);
    } else if (process.platform === 'win32') {
      const psScript = "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class IdleTime { [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } [DllImport(\"user32.dll\")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii); public static uint GetIdleMs() { LASTINPUTINFO lii = new LASTINPUTINFO(); lii.cbSize = (uint)Marshal.SizeOf(lii); return GetLastInputInfo(ref lii) ? unchecked((uint)Environment.TickCount - lii.dwTime) : 0; } }'; Write-Output ([Math]::Floor([IdleTime]::GetIdleMs() / 1000))";
      const sec = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { encoding: 'utf8', timeout: 1800, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
      if (Number.isFinite(sec) && sec >= 0) return Math.floor(sec);
    }
  } catch {}
  return null;
}

function claimDedupSlot(getConfigDir, withFileLock, writePrivateJsonAtomic, conversationId, fingerprint) {
  if (!conversationId) return { claimed: true, token: '' };
  try {
    const dedupPath = path.join(getConfigDir(), 'stop-notify-dedup.json');
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    return withFileLock(path.join(getConfigDir(), '.stop-dedup.lock'), () => {
      let map = {};
      try {
        if (fs.existsSync(dedupPath)) {
          const parsed = JSON.parse(fs.readFileSync(dedupPath, 'utf8'));
          if (parsed && typeof parsed === 'object') map = parsed;
        }
      } catch {}
      const now = Date.now();
      const entry = map[conversationId];
      if (entry) {
        const ts = typeof entry === 'number' ? entry : Number(entry.ts || 0);
        const prevFp = typeof entry === 'object' && entry ? String(entry.fp || '') : '';
        if (ts && now - ts < DEDUP_WINDOW_MS && (!fingerprint || !prevFp || prevFp === fingerprint)) {
          return { claimed: false, token: '' };
        }
      }
      for (const [k, v] of Object.entries(map)) {
        const ts = typeof v === 'number' ? v : Number(v?.ts || 0);
        if (!Number.isFinite(ts) || now - ts > DEDUP_RETENTION_MS) delete map[k];
      }
      map[conversationId] = { ts: now, fp: fingerprint || '', token };
      writePrivateJsonAtomic(dedupPath, map);
      return { claimed: true, token };
    });
  } catch {
    return { claimed: true, token: '' };
  }
}

function releaseDedupSlot(getConfigDir, withFileLock, writePrivateJsonAtomic, conversationId, token) {
  if (!conversationId || !token) return;
  try {
    const dedupPath = path.join(getConfigDir(), 'stop-notify-dedup.json');
    if (!fs.existsSync(dedupPath)) return;
    withFileLock(path.join(getConfigDir(), '.stop-dedup.lock'), () => {
      const parsed = JSON.parse(fs.readFileSync(dedupPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed[conversationId]?.token === token) {
        delete parsed[conversationId];
        writePrivateJsonAtomic(dedupPath, parsed);
      }
    });
  } catch {}
}

let getPluginRootRef = null;
try {
  const [
    { getConfigDir, getPluginRoot, loadConfig, loadState, resolveStopNotifyMode, stripProcessProxyEnv },
    { readStdinWithStatus, sanitizeInlineCode, withFileLock, writePrivateJsonAtomic },
  ] = await Promise.all([import('./lib/config.mjs'), import('./lib/io-utils.mjs')]);
  getPluginRootRef = getPluginRoot;

  const { data: rawStdin, timedOut } = await readStdinWithStatus(1200);
  if (timedOut || !rawStdin.trim()) throw new Error('__skip__');
  let payload;
  try { payload = JSON.parse(rawStdin); } catch { throw new Error('__skip__'); }
  if (!payload || typeof payload !== 'object') throw new Error('__skip__');

  if (payload.continuationActive === true || payload.continuation_active === true) throw new Error('__skip__');
  if (payload.fullyIdle === false || payload.fully_idle === false) throw new Error('__skip__');
  const reason = String(payload.terminationReason || payload.termination_reason || 'COMPLETED').trim().toUpperCase();
  const isError = reason === 'ERROR' || Boolean(payload.error);
  if (!isError && SKIP_REASONS.has(reason)) throw new Error('__skip__');

  const config = loadConfig();
  const notifyMode = resolveStopNotifyMode(config);
  if (notifyMode === 'off') throw new Error('__skip__');
  if (!config.feishu.appId || !config.feishu.appSecret) throw new Error('__skip__');
  const receiveId = config.notifications.defaultReceiveId || config.security.allowedOpenIds?.[0] || '';
  const receiveIdType = /^oc_/i.test(receiveId)
    ? 'chat_id'
    : config.notifications.defaultReceiveId ? config.notifications.defaultReceiveIdType || 'open_id' : 'open_id';
  if (!receiveId) throw new Error('__skip__');
  if (notifyMode === 'away') {
    const idleSec = getSystemIdleSeconds();
    if (idleSec !== null && idleSec < Math.max(10, Number(config.notifications.awayIdleSeconds || 120))) throw new Error('__skip__');
  }

  const [
    { findBoundTopicForConversation, resolveDefaultTopicChatId },
    { extractLatestAskQuestion, extractLatestAssistantReply, extractStopReplyPreview, getDesktopSessionDetail, isSubagentConversation },
    { buildCard, chunkButtons, createFeishuClient, replyCard, sanitizeForFeishuMarkdown, sendCard },
  ] = await Promise.all([
    import('./lib/bridge-helpers.mjs'),
    import('./lib/desktop-sessions.mjs'),
    import('./lib/feishu-api.mjs'),
  ]);

  const conversationId = String(payload.conversationId || payload.conversation_id || '').trim();
  if (conversationId && isSubagentConversation(conversationId)) throw new Error('__skip__');

  const transcriptPath = payload.transcriptPath || payload.transcript_path || '';
  const replyMeta = transcriptPath ? extractLatestAssistantReply(transcriptPath, { maxChars: 1440 }) : null;
  const fp = replyMeta?.stepIndex != null ? `${reason}:${replyMeta.stepIndex}` : payload.error ? `ERR:${String(payload.error).slice(0, 40)}` : '';
  const dedupClaim = claimDedupSlot(getConfigDir, withFileLock, writePrivateJsonAtomic, conversationId, fp);
  if (!dedupClaim.claimed) throw new Error('__skip__');

  stripProcessProxyEnv(config.feishu.proxy);
  const client = createFeishuClient(config, { quiet: true });
  const state = loadState();
  const captureFile = process.env.FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE;
  const workspaceDir = String(payload.cwd || payload.workspacePaths?.[0] || '').trim();
  const workspaceName = sanitizeInlineCode(workspaceDir ? path.basename(workspaceDir) || workspaceDir : '未指定目录', 80) || '未指定目录';
  const modelName = sanitizeInlineCode(payload.modelName || '', 64);
  const promptPreview = String(payload.lastUserInput || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const replyPreviewInfo = extractStopReplyPreview({ conversationId, transcriptPath, maxChars: 360 });

  let latestAskQuestions = transcriptPath ? extractLatestAskQuestion(transcriptPath) : null;
  if (!latestAskQuestions && conversationId) {
    const detail = getDesktopSessionDetail(conversationId);
    latestAskQuestions = detail?.brainDir ? extractLatestAskQuestion(detail.brainDir) : null;
  }
  const singleAskQuestion = Array.isArray(latestAskQuestions) && latestAskQuestions.length === 1 && !latestAskQuestions[0]?.isMultiSelect &&
    latestAskQuestions[0]?.options?.length >= 1 && latestAskQuestions[0]?.options?.length <= 4 ? latestAskQuestions[0] : null;
  const ASK_BADGES = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];
  const buildDesktopAskRows = (extraThreadRootId = '') => {
    if (!singleAskQuestion || !conversationId) return [];
    return chunkButtons(singleAskQuestion.options.map((_o, idx) => ({
      label: `${ASK_BADGES[idx] || `${idx + 1}.`} 选${idx + 1}并接管`,
      type: idx === 0 ? 'primary' : 'default',
      value: { cmd: 'desktop_ask_answer', arg: conversationId, cwd: workspaceDir, q: 0, o: idx, ...(extraThreadRootId ? { threadRootId: extraThreadRootId } : {}) },
    })), 2);
  };

  const lines = [
    `- **工作区**：\`${workspaceName}\``,
    conversationId ? `- **会话 ID**：\`${sanitizeInlineCode(conversationId.slice(0, 8), 16)}\`` : '',
    modelName ? `- **模型**：\`${modelName}\`` : '',
    `- **结束状态**：\`${sanitizeInlineCode(reason, 48)}\``,
    promptPreview ? `- **任务内容**：${sanitizeForFeishuMarkdown(promptPreview)}` : '',
    payload.error ? `- **错误摘要**：\`${sanitizeInlineCode(String(payload.error), 160)}\`` : '',
  ].filter(Boolean);
  if (replyPreviewInfo?.preview) lines.push('', '**结果预览：**', `> ${sanitizeForFeishuMarkdown(replyPreviewInfo.preview).replace(/\n+/g, '\n> ')}`);

  const muteRow = notifyMode === 'on'
    ? [{ label: '🧠 改为仅离开提醒', value: { cmd: 'notify_mode', arg: 'away' } }, { label: '🔕 关闭桌面提醒', value: { cmd: 'notify_mode', arg: 'off' } }]
    : [{ label: '🔕 关闭桌面提醒', value: { cmd: 'notify_mode', arg: 'off' } }];

  const boundTopic = conversationId ? findBoundTopicForConversation(state, conversationId) : null;
  if (boundTopic) {
    const tRoot = boundTopic.threadRootId;
    const topicActionRow = [
      boundTopic.matchType === 'desktop'
        ? { label: '🔄 同步电脑最新进展', type: 'primary', value: { cmd: 'desktop_sync_latest', arg: conversationId, threadRootId: tRoot } }
        : { label: '📄 查看完整回复', type: 'primary', value: { cmd: 'desktop_last_reply', arg: conversationId, threadRootId: tRoot } },
      { label: '🧵 另开新话题', value: { cmd: 'takeover_new_topic', arg: conversationId, cwd: workspaceDir, summary: promptPreview.slice(0, 48), threadRootId: tRoot } },
      { label: '🔓 结束本楼追踪', value: { cmd: 'unlink_topic', threadRootId: tRoot } },
      { label: '⚙️ 控制面板', value: { cmd: 'panel', threadRootId: tRoot } },
    ];
    const topicCard = buildCard({
      title: isError ? '⚠️ 电脑端任务异常结束（本话题）' : '🔔 电脑端有新进展（已回流本话题）',
      template: isError ? 'orange' : 'green',
      markdown: lines.join('\n'),
      buttonRows: [...buildDesktopAskRows(tRoot), ...chunkButtons(topicActionRow, 2), muteRow.map((b) => ({ ...b, value: { ...b.value, threadRootId: tRoot } }))],
      footer: boundTopic.matchType === 'desktop'
        ? '已自动回流至原接管话题楼 · 点「🔄 同步电脑最新进展」即可将新回复注入本话题'
        : '已自动回流至原 CLI 关联话题楼 · 点「🔓 结束本楼追踪」可关闭后续自动回流',
    });
    if (captureFile) {
      fs.mkdirSync(path.dirname(captureFile), { recursive: true });
      fs.writeFileSync(captureFile, `${JSON.stringify({ route: 'topic_thread', chatId: boundTopic.chatId, threadRootId: tRoot, matchType: boundTopic.matchType, card: topicCard }, null, 2)}\n`, 'utf8');
      throw new Error('__skip__');
    }
    try {
      const topicTimedOutSym = Symbol('topic_timeout');
      const outcome = await Promise.race([
        replyCard(client, { messageId: tRoot, card: topicCard, replyInThread: true }),
        new Promise((resolve) => { const t = setTimeout(() => resolve(topicTimedOutSym), 6000); t.unref(); }),
      ]);
      if (outcome === topicTimedOutSym) console.error('[feishu-stop-notify] Topic reply timed out waiting after 6s; skipping P2P fallback to avoid duplicate cards');
      throw new Error('__skip__');
    } catch (err) {
      if (err?.message === '__skip__') throw err;
      console.error('[feishu-stop-notify] Topic reply failed, falling back to P2P:', err?.message || err);
    }
  }

  const hasTopicGroup = Boolean(resolveDefaultTopicChatId(state, config));
  const actionRow = [];
  if (conversationId) {
    if (hasTopicGroup) {
      actionRow.push(
        { label: '🧵 新开话题接管', type: 'primary', value: { cmd: 'takeover_new_topic', arg: conversationId, cwd: workspaceDir, summary: promptPreview.slice(0, 48) } },
        { label: '📱 当前私聊接管', value: { cmd: 'takeover', arg: conversationId, cwd: workspaceDir, summary: promptPreview.slice(0, 48) } },
      );
    } else {
      actionRow.push({ label: '📱 接管此对话', type: 'primary', value: { cmd: 'takeover', arg: conversationId, cwd: workspaceDir, summary: promptPreview.slice(0, 48) } });
    }
  }
  if (replyPreviewInfo?.preview && conversationId) actionRow.push({ label: '📄 查看完整回复', value: { cmd: 'desktop_last_reply', arg: conversationId } });
  if (workspaceDir) actionRow.push({ label: '📂 切到此目录', value: { cmd: 'cd', arg: workspaceDir } });
  actionRow.push({ label: '⚙️ 控制面板', value: { cmd: 'panel' } });

  const card = buildCard({
    title: isError ? '⚠️ 本地 Antigravity 任务异常结束' : '🔔 本地 Antigravity 任务已完成',
    template: isError ? 'orange' : 'green',
    markdown: lines.join('\n'),
    buttonRows: [...buildDesktopAskRows(), ...chunkButtons(actionRow, 3), muteRow],
    footer: conversationId
      ? (hasTopicGroup ? '点「🧵 新开话题接管」在话题群独立承接，或点「📱 当前私聊接管」快速续聊' : '点「📱 接管此对话」将同步电脑端最新回复并在手机飞书无缝续聊')
      : '点下方按钮可快速切换目录或打开控制面板',
  });

  if (captureFile) {
    fs.mkdirSync(path.dirname(captureFile), { recursive: true });
    fs.writeFileSync(captureFile, `${JSON.stringify({ route: 'p2p', receiveId, receiveIdType, hasTopicGroup, card }, null, 2)}\n`, 'utf8');
  } else {
    try {
      await Promise.race([
        sendCard(client, { receiveId, receiveIdType, card }),
        new Promise((_, reject) => { const t = setTimeout(() => reject(new Error('Feishu notification timeout')), 4000); t.unref(); }),
      ]);
    } catch (sendErr) {
      releaseDedupSlot(getConfigDir, withFileLock, writePrivateJsonAtomic, conversationId, dedupClaim.token);
      throw sendErr;
    }
  }
} catch (err) {
  if (err?.message !== '__skip__') {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND') {
      console.error(`[feishu-stop-notify] Missing node_modules; run: cd "${getPluginRootRef?.() || '.'}" && npm install --omit=dev`);
    } else {
      console.error('[feishu-stop-notify] Ignored notification error:', err?.message || err);
    }
  }
} finally {
  process.stdout.write('{}\n');
  process.exit(0);
}
