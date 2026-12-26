if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1' && /(?:^|[\\/])stop-notify\.mjs$/i.test(process.argv[1] || '')) {
  process.stdout.write('{}\n');
  process.exit(0);
}

export function parseHidIdleNs(ioregOutput) {
  const m = String(ioregOutput || '').match(/(?:^|[\s,{])"?HIDIdleTime"?\s*=\s*(\d+)/);
  if (!m) return null;
  const ns = Number(m[1]);
  return Number.isFinite(ns) && ns >= 0 ? ns : null;
}

const SKIP_REASONS = new Set(['TERMINAL_STEP_TYPE', 'USER_CANCELED', 'TERMINAL_CUSTOM_HOOK']), DEDUP_WIN = 15_000, DEDUP_KEEP = 5 * 60_000, ASK_BADGES = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];

function getSystemIdleSeconds(execFileSync) {
  if (process.env.FEISHU_REMOTE_TEST_IDLE_SECONDS !== undefined) { const v = Number(process.env.FEISHU_REMOTE_TEST_IDLE_SECONDS); return Number.isFinite(v) && v >= 0 ? Math.floor(v) : null; }
  try {
    if (process.platform === 'darwin') { const ns = parseHidIdleNs(execFileSync('ioreg', ['-c', 'IOHIDSystem'], { encoding: 'utf8', timeout: 1200, stdio: ['ignore', 'pipe', 'ignore'] })); if (ns !== null) return Math.floor(ns / 1e9); }
    else if (process.platform === 'linux') { const ms = Number(execFileSync('xprintidle', [], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()); if (Number.isFinite(ms) && ms >= 0) return Math.floor(ms / 1000); }
    else if (process.platform === 'win32') { const s = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class IdleTime { [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; } [DllImport(\"user32.dll\")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii); public static uint GetIdleMs() { LASTINPUTINFO lii = new LASTINPUTINFO(); lii.cbSize = (uint)Marshal.SizeOf(lii); return GetLastInputInfo(ref lii) ? unchecked((uint)Environment.TickCount - lii.dwTime) : 0; } }'; Write-Output ([Math]::Floor([IdleTime]::GetIdleMs() / 1000))"], { encoding: 'utf8', timeout: 1800, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim()); if (Number.isFinite(s) && s >= 0) return Math.floor(s); }
  } catch {}
  return null;
}

function claimDedupSlot(fs, path, getConfigDir, withFileLock, writePrivateJsonAtomic, cid, fp) {
  if (!cid) return { claimed: true, token: '' };
  try {
    const p = path.join(getConfigDir(), 'stop-notify-dedup.json'), tok = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    return withFileLock(path.join(getConfigDir(), '.stop-dedup.lock'), () => {
      let map = {}; try { if (fs.existsSync(p)) { const d = JSON.parse(fs.readFileSync(p, 'utf8')); if (d && typeof d === 'object') map = d; } } catch {}
      const now = Date.now(), e = map[cid];
      if (e) { const ts = typeof e === 'number' ? e : Number(e.ts || 0), pfp = typeof e === 'object' ? String(e.fp || '') : ''; if (ts && now - ts < DEDUP_WIN && (!fp || !pfp || pfp === fp)) return { claimed: false, token: '' }; }
      for (const [k, v] of Object.entries(map)) { const ts = typeof v === 'number' ? v : Number(v?.ts || 0); if (!Number.isFinite(ts) || now - ts > DEDUP_KEEP) delete map[k]; }
      map[cid] = { ts: now, fp: fp || '', token: tok }; writePrivateJsonAtomic(p, map); return { claimed: true, token: tok };
    });
  } catch { return { claimed: true, token: '' }; }
}

function releaseDedupSlot(fs, path, getConfigDir, withFileLock, writePrivateJsonAtomic, cid, tok) {
  if (!cid || !tok) return;
  try { const p = path.join(getConfigDir(), 'stop-notify-dedup.json'); if (fs.existsSync(p)) withFileLock(path.join(getConfigDir(), '.stop-dedup.lock'), () => { const d = JSON.parse(fs.readFileSync(p, 'utf8')); if (d?.[cid]?.token === tok) { delete d[cid]; writePrivateJsonAtomic(p, d); } }); } catch {}
}

async function runStopNotifyHook() {
  let getPluginRootRef = null;
  try {
    const [{ execFileSync }, { default: fs }, { default: path }, cfgMod, ioMod] = await Promise.all([
      import('node:child_process'),
      import('node:fs'),
      import('node:path'),
      import('./lib/config.mjs'),
      import('./lib/io-utils.mjs'),
    ]);
    const { findBoundTopicForConversation, getConfigDir, getPluginRoot, loadConfigReadonly, loadStateReadonly, resolveStopNotifyMode, stripProcessProxyEnv } = cfgMod;
    const { readStdinWithStatus, safeSliceUtf16, sanitizeInlineCode, truncateSafe, withFileLock, writePrivateJsonAtomic } = ioMod;
    getPluginRootRef = getPluginRoot;
    const { data: rawStdin, timedOut } = await readStdinWithStatus(1200);
    if (timedOut || !rawStdin.trim()) throw new Error('__skip__');
    let payload; try { payload = JSON.parse(rawStdin); } catch { throw new Error('__skip__'); }
    if (!payload || typeof payload !== 'object' || payload.continuationActive === true || payload.continuation_active === true || payload.fullyIdle === false || payload.fully_idle === false) throw new Error('__skip__');
    const reason = String(payload.terminationReason || payload.termination_reason || 'COMPLETED').trim().toUpperCase(), isError = reason === 'ERROR' || Boolean(payload.error);
    if (!isError && SKIP_REASONS.has(reason)) throw new Error('__skip__');

    const config = loadConfigReadonly(), notifyMode = resolveStopNotifyMode(config);
    if (notifyMode === 'off' || !config.feishu.appId || !config.feishu.appSecret) throw new Error('__skip__');
    const receiveId = config.notifications.defaultReceiveId || config.security.allowedOpenIds?.[0] || '', receiveIdType = /^oc_/i.test(receiveId) ? 'chat_id' : config.notifications.defaultReceiveId ? config.notifications.defaultReceiveIdType || 'open_id' : 'open_id';
    if (!receiveId) throw new Error('__skip__');
    if (notifyMode === 'away') { const idle = getSystemIdleSeconds(execFileSync); if (idle !== null && idle < Math.max(10, Number(config.notifications.awayIdleSeconds || 120))) throw new Error('__skip__'); }

    const [{ extractLatestAskQuestion, extractLatestAssistantReply, extractStopReplyPreview, getDesktopSessionDetail, isSubagentConversation }, { buildCard, chunkButtons, sanitizeForFeishuMarkdown }] = await Promise.all([import('./lib/desktop-sessions.mjs'), import('./lib/card-primitives.mjs')]);
    const convId = String(payload.conversationId || payload.conversation_id || '').trim();
    if (convId && isSubagentConversation(convId)) throw new Error('__skip__');
    const transcriptPath = payload.transcriptPath || payload.transcript_path || '', replyMeta = transcriptPath ? extractLatestAssistantReply(transcriptPath, { maxChars: 1440 }) : null;
    const fp = replyMeta?.stepIndex != null ? `${reason}:${replyMeta.stepIndex}` : payload.error ? `ERR:${String(payload.error).slice(0, 40)}` : '';
    const dedup = claimDedupSlot(fs, path, getConfigDir, withFileLock, writePrivateJsonAtomic, convId, fp);
    if (!dedup.claimed) throw new Error('__skip__');

    const state = loadStateReadonly(), captureFile = process.env.FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE, wsDir = String(payload.cwd || payload.workspacePaths?.[0] || '').trim();
    const wsName = sanitizeInlineCode(wsDir ? path.basename(wsDir) || wsDir : '未指定目录', 80) || '未指定目录', modelName = sanitizeInlineCode(payload.modelName || '', 64);
    const promptPrev = safeSliceUtf16(String(payload.lastUserInput || '').replace(/\s+/g, ' ').trim(), 0, 120);
    const replyPrev = replyMeta?.text ? truncateSafe(replyMeta.text.trim(), 360) : (extractStopReplyPreview({ conversationId: convId, transcriptPath: '', maxChars: 360 })?.preview || '');
    let latestAsk = replyMeta?.askQuestions || null; if (!latestAsk && convId) { const d = getDesktopSessionDetail(convId); latestAsk = d?.brainDir ? extractLatestAskQuestion(d.brainDir) : null; }
    const singleAsk = Array.isArray(latestAsk) && latestAsk.length === 1 && !latestAsk[0]?.isMultiSelect && latestAsk[0]?.options?.length >= 1 && latestAsk[0]?.options?.length <= 4 ? latestAsk[0] : null;
    const buildAskRows = (tRoot = '') => !singleAsk || !convId ? [] : chunkButtons(singleAsk.options.map((_o, i) => ({ label: `${ASK_BADGES[i] || `${i + 1}.`} 选${i + 1}并接管`, type: i === 0 ? 'primary' : 'default', value: { cmd: 'desktop_ask_answer', arg: convId, cwd: wsDir, q: 0, o: i, ...(tRoot ? { threadRootId: tRoot } : {}) } })), 2);

    const lines = [`- **工作区**：\`${wsName}\``, convId && `- **会话 ID**：\`${sanitizeInlineCode(convId.slice(0, 8), 16)}\``, modelName && `- **模型**：\`${modelName}\``, `- **结束状态**：\`${sanitizeInlineCode(reason, 48)}\``, promptPrev && `- **任务内容**：${sanitizeForFeishuMarkdown(promptPrev)}`, payload.error && `- **错误摘要**：\`${sanitizeInlineCode(String(payload.error), 160)}\``, ...(replyPrev ? ['', '**结果预览：**', `> ${sanitizeForFeishuMarkdown(replyPrev).replace(/\n+/g, '\n> ')}`] : [])].filter(Boolean);
    const muteRow = notifyMode === 'on' ? [{ label: '🧠 改为仅离开提醒', value: { cmd: 'notify_mode', arg: 'away' } }, { label: '🔕 关闭桌面提醒', value: { cmd: 'notify_mode', arg: 'off' } }] : [{ label: '🔕 关闭桌面提醒', value: { cmd: 'notify_mode', arg: 'off' } }];

    let feishuApi = null, client = null;
    const ensureClient = async () => { if (!client) { feishuApi = await import('./lib/feishu-api.mjs'); stripProcessProxyEnv(config.feishu.proxy); client = feishuApi.createFeishuClient(config, { quiet: true }); } };
    const writeCap = (obj) => { fs.mkdirSync(path.dirname(captureFile), { recursive: true }); fs.writeFileSync(captureFile, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); };
    const promptSum = safeSliceUtf16(promptPrev, 0, 48);

    const bound = convId ? findBoundTopicForConversation(state, convId) : null;
    if (bound) {
      const tRoot = bound.threadRootId;
      const topicBtns = [bound.matchType === 'desktop' ? { label: '🔄 同步电脑最新进展', type: 'primary', value: { cmd: 'desktop_sync_latest', arg: convId, threadRootId: tRoot } } : { label: '📄 查看完整回复', type: 'primary', value: { cmd: 'desktop_last_reply', arg: convId, threadRootId: tRoot } }, { label: '🧵 另开新话题', value: { cmd: 'takeover_new_topic', arg: convId, cwd: wsDir, summary: promptSum, threadRootId: tRoot } }, { label: '🔓 结束本楼追踪', value: { cmd: 'unlink_topic', threadRootId: tRoot } }, { label: '⚙️ 控制面板', value: { cmd: 'panel', threadRootId: tRoot } }];
      const topicCard = buildCard({ title: isError ? '⚠️ 电脑端任务异常结束（本话题）' : '🔔 电脑端有新进展（已回流本话题）', template: isError ? 'orange' : 'green', markdown: lines.join('\n'), buttonRows: [...buildAskRows(tRoot), ...chunkButtons(topicBtns, 2), muteRow.map((b) => ({ ...b, value: { ...b.value, threadRootId: tRoot } }))], footer: bound.matchType === 'desktop' ? '已自动回流至原接管话题楼 · 点「🔄 同步电脑最新进展」即可将新回复注入本话题' : '已自动回流至原 CLI 关联话题楼 · 点「🔓 结束本楼追踪」可关闭后续自动回流' });
      if (captureFile) { writeCap({ route: 'topic_thread', chatId: bound.chatId, threadRootId: tRoot, matchType: bound.matchType, card: topicCard }); throw new Error('__skip__'); }
      try {
        await ensureClient();
        const sym = Symbol('t'), out = await Promise.race([feishuApi.replyCard(client, { messageId: tRoot, card: topicCard, replyInThread: true }), new Promise((r) => { setTimeout(() => r(sym), 6000).unref(); })]);
        if (out === sym) console.error('[feishu-stop-notify] Topic reply timed out waiting after 6s; skipping P2P fallback to avoid duplicate cards');
        throw new Error('__skip__');
      } catch (err) { if (err?.message === '__skip__') throw err; console.error('[feishu-stop-notify] Topic reply failed, falling back to P2P:', err?.message || err); }
    }

    const hasTopicGroup = Boolean(String(config?.notifications?.defaultTopicChatId || '').trim() || String(state?.lastTopicChatId || '').trim() || Object.keys(state?.chats || {}).some((k) => k.includes('#')));
    const actionRow = [...(convId ? (hasTopicGroup ? [{ label: '🧵 新开话题接管', type: 'primary', value: { cmd: 'takeover_new_topic', arg: convId, cwd: wsDir, summary: promptSum } }, { label: '📱 当前私聊接管', value: { cmd: 'takeover', arg: convId, cwd: wsDir, summary: promptSum } }] : [{ label: '📱 接管此对话', type: 'primary', value: { cmd: 'takeover', arg: convId, cwd: wsDir, summary: promptSum } }]) : []), ...(replyPrev && convId ? [{ label: '📄 查看完整回复', value: { cmd: 'desktop_last_reply', arg: convId } }] : []), ...(wsDir ? [{ label: '📂 切到此目录', value: { cmd: 'cd', arg: wsDir } }] : []), { label: '⚙️ 控制面板', value: { cmd: 'panel' } }];
    const card = buildCard({ title: isError ? '⚠️ 本地 Antigravity 任务异常结束' : '🔔 本地 Antigravity 任务已完成', template: isError ? 'orange' : 'green', markdown: lines.join('\n'), buttonRows: [...buildAskRows(), ...chunkButtons(actionRow, 3), muteRow], footer: convId ? (hasTopicGroup ? '点「🧵 新开话题接管」在话题群独立承接，或点「📱 当前私聊接管」快速续聊' : '点「📱 接管此对话」将同步电脑端最新回复并在手机飞书无缝续聊') : '点下方按钮可快速切换目录或打开控制面板' });

    if (captureFile) writeCap({ route: 'p2p', receiveId, receiveIdType, hasTopicGroup, card });
    else {
      try { await ensureClient(); await Promise.race([feishuApi.sendCard(client, { receiveId, receiveIdType, card }), new Promise((_, rej) => { setTimeout(() => rej(new Error('Feishu notification timeout')), 4000).unref(); })]); }
      catch (sendErr) { releaseDedupSlot(fs, path, getConfigDir, withFileLock, writePrivateJsonAtomic, convId, dedup.token); throw sendErr; }
    }
  } catch (err) {
    if (err?.message !== '__skip__') console.error(err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND' ? `[feishu-stop-notify] Missing node_modules; run: cd "${getPluginRootRef?.() || '.'}" && npm install --omit=dev` : `[feishu-stop-notify] Ignored notification error: ${err?.message || err}`);
  } finally { process.stdout.write('{}\n'); process.exit(0); }
}

async function isMainEntry() {
  if (!process.argv[1]) return false;
  const [{ pathToFileURL }, { default: path }] = await Promise.all([import('node:url'), import('node:path')]);
  if (import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) return true;
  try { const { default: fs } = await import('node:fs'); return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; }
  catch { return false; }
}

if (await isMainEntry()) {
  if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1') { process.stdout.write('{}\n'); process.exit(0); }
  await runStopNotifyHook();
}
