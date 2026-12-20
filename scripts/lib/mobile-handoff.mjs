import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureConfigDir, getHandoffsDir, loadStateReadonly } from './config.mjs';
import { writePrivateFileAtomic } from './io-utils.mjs';
import { extractLatestAssistantReply, extractTranscriptTurns, getDesktopSessionDetail, getDesktopSessionMeta, getDesktopSessionMetaMap, getGeminiRoot } from './desktop-sessions.mjs';
import { buildCard, chunkButtons, sanitizeForFeishuMarkdown } from './feishu-cards.mjs';

const isSafeConvId = (id) => { const s = String(id || '').trim(); return Boolean(s && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s) && !s.includes('..')); };
const CLIP_CMDS = () => (process.platform === 'darwin' ? [['pbcopy', []]] : process.platform === 'win32' ? [['clip', []]] : [['wl-copy', []], ['xclip', ['-selection', 'clipboard']], ['xsel', ['--clipboard', '--input']]]);
const CLIP_ERR = () => (process.platform === 'linux' ? 'No clipboard utility available (wl-copy/xclip/xsel)' : 'Clipboard copy failed');

export function buildCliResumeCommand(cwd, conversationId = '') {
  const dir = String(cwd || os.homedir()).trim() || os.homedir(), conv = String(conversationId || '').trim(), part = isSafeConvId(conv) ? ` --conversation ${conv}` : '';
  return process.platform === 'win32' ? `cd /d "${dir.replace(/"/g, '\\"')}" && agy${part}` : `cd '${dir.replace(/'/g, `'\\''`)}' && agy${part}`;
}

export function copyToSystemClipboard(text) {
  const payload = String(text ?? ''), tf = process.env.FEISHU_REMOTE_TEST_CLIPBOARD_FILE;
  if (tf) { try { fs.mkdirSync(path.dirname(tf), { recursive: true }); fs.writeFileSync(tf, payload, { encoding: 'utf8', mode: 0o600 }); return { ok: true, method: 'test-file' }; } catch (e) { return { ok: false, method: 'test-file', error: e?.message || String(e) }; } }
  for (const [bin, args] of CLIP_CMDS()) try { execFileSync(bin, args, { input: payload, encoding: 'utf8', timeout: 2500, ...(process.platform === 'win32' ? { windowsHide: true } : {}), stdio: ['pipe', 'ignore', 'pipe'] }); return { ok: true, method: bin }; } catch {}
  return { ok: false, method: 'none', error: CLIP_ERR() };
}

const runClipAsync = (bin, args, payload, timeoutMs = 2500) => new Promise((resolve) => {
  let doneFlag = false, child, stderr = '';
  const done = (ok, error = '') => { if (!doneFlag) { doneFlag = true; clearTimeout(timer); resolve({ ok, method: ok ? bin : 'none', ...(error ? { error } : {}) }); } };
  const timer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} done(false, 'Clipboard timeout'); }, timeoutMs); timer.unref?.();
  try { child = spawn(bin, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] }); } catch (e) { done(false, e?.message || String(e)); return; }
  child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); }); child.stdin?.on('error', () => {});
  child.on('error', (e) => done(false, e?.message || String(e))); child.on('close', (c) => done(c === 0, c === 0 ? '' : stderr.trim() || `Exited with code ${c}`));
  try { child.stdin.write(payload); child.stdin.end(); } catch (e) { done(false, e?.message || String(e)); }
});

export async function copyToSystemClipboardAsync(text) {
  const payload = String(text ?? ''), tf = process.env.FEISHU_REMOTE_TEST_CLIPBOARD_FILE;
  if (tf) { try { await fs.promises.mkdir(path.dirname(tf), { recursive: true }); await fs.promises.writeFile(tf, payload, { encoding: 'utf8', mode: 0o600 }); return { ok: true, method: 'test-file' }; } catch (e) { return { ok: false, method: 'test-file', error: e?.message || String(e) }; } }
  for (const [bin, args] of CLIP_CMDS()) { const r = await runClipAsync(bin, args, payload); if (r.ok) return r; }
  return { ok: false, method: 'none', error: CLIP_ERR() };
}

export function buildDesktopReturnPrompt({ conversationId = '', cwd = '', title = '', originDesktopSession = null, modifiedFiles = [], turns = [], lastAssistantReply = '', transcriptPath = '' } = {}) {
  const files = Array.isArray(modifiedFiles) ? modifiedFiles.filter(Boolean).slice(0, 10) : [];
  const tLines = (Array.isArray(turns) ? turns.slice(-6) : []).map((t) => { const s = String(t.text || '').replace(/\s+/g, ' ').trim().slice(0, 400); return s ? `- ${t.role === 'user' ? '用户' : '助手'}：${s}` : ''; }).filter(Boolean);
  const reply = String(lastAssistantReply || '').trim();
  return [
    '[手机飞书端进展回流]', `- 手机端 CLI 会话 ID：${conversationId || '未知'}`, cwd && `- 工作目录：${cwd}`, title && `- 会话摘要：${title}`,
    originDesktopSession?.id && `- 关联原桌面端会话：${originDesktopSession.title || '(无标题)'} (${originDesktopSession.id})`, transcriptPath && `- 手机端完整日志：${transcriptPath}`,
    ...(files.length ? ['', '手机端修改过的本地文件：', ...files.map((f) => `- ${f}`)] : []),
    ...(tLines.length ? ['', '最近对话摘录：', ...tLines] : []),
    ...(reply ? ['', '手机端最新回复结论：', reply.length > 2000 ? `${reply.slice(0, 2000)}...\n(完整内容见上方手机端完整日志)` : reply] : []),
    '', '请结合以上手机端进展，先按需重新读取变更过的本地文件，再继续推进后续工作。',
  ].filter((x) => typeof x === 'string').join('\n');
}

const scoreCwdMatch = (aRaw, bRaw) => {
  if (!aRaw || !bRaw) return 0;
  const a = path.resolve(aRaw), b = path.resolve(bRaw); if (a === b) return 60;
  const sub = (t, base) => { const r = path.relative(base, t); return Boolean(r && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)); };
  return (sub(a, b) || sub(b, a)) ? 40 : 0;
};

export function listMobileSessions({ cwd = '', originDesktopId = '', limit = 10 } = {}) {
  const state = loadStateReadonly(), byId = new Map();
  const upsert = (cid, rec) => { const id = String(cid || '').trim(); if (!id) return; const p = byId.get(id); byId.set(id, !p ? { id, ...rec } : { ...p, ...rec, isCurrent: Boolean(p.isCurrent || rec.isCurrent), cwd: rec.cwd || p.cwd || '', summary: rec.summary || p.summary || '', originDesktopSession: rec.originDesktopSession || p.originDesktopSession || null, lastTurnArtifacts: rec.lastTurnArtifacts || p.lastTurnArtifacts || null, lastActiveAt: Math.max(Number(p.lastActiveAt || 0), Number(rec.lastActiveAt || 0)) }); };
  for (const [chatKey, info] of Object.entries(state.chats || {})) {
    if (!info || typeof info !== 'object') continue;
    const chatAt = Number(info.lastActiveAt || 0);
    if (info.conversationId) upsert(info.conversationId, { chatKey, cwd: info.cwd || '', summary: '', isCurrent: true, originDesktopSession: info.originDesktopSession || null, lastTurnArtifacts: info.lastTurnArtifacts?.conversationId === info.conversationId ? info.lastTurnArtifacts : null, lastActiveAt: chatAt });
    for (const it of Array.isArray(info.recentConversations) ? info.recentConversations : []) {
      if (!it?.id) continue;
      const origin = info.originDesktopSession && it.originDesktopId === info.originDesktopSession.id ? info.originDesktopSession : it.originDesktopId ? { id: it.originDesktopId, title: it.originDesktopTitle || '' } : null;
      upsert(it.id, { chatKey, cwd: it.cwd || info.cwd || '', summary: it.summary || '', isCurrent: info.conversationId === it.id, originDesktopSession: origin, lastTurnArtifacts: info.lastTurnArtifacts?.conversationId === it.id ? info.lastTurnArtifacts : null, updatedAt: it.updatedAt || '', lastActiveAt: Math.max(it.updatedAt ? Date.parse(it.updatedAt) || 0 : 0, info.conversationId === it.id ? chatAt : 0) });
    }
  }
  const oN = String(originDesktopId || '').trim(), cN = String(cwd || '').trim(), metaMap = getDesktopSessionMetaMap([...byId.keys()]);
  return [...byId.values()].map((e) => {
    const d = metaMap.get(e.id) || null, resolvedCwd = d?.workspace || e.cwd || '', oid = e.originDesktopSession?.id || '';
    const om = oN && oid && (oid === oN || oid.startsWith(oN) || oN.startsWith(oid));
    return { conversationId: e.id, title: d?.title || e.summary || '(无标题手机会话)', summary: e.summary || '', cwd: resolvedCwd, chatKey: e.chatKey || '', isCurrent: Boolean(e.isCurrent), stepCount: d?.stepCount || 0, running: Boolean(d?.running), lastModifiedTime: d?.lastModifiedTime || e.updatedAt || '', lastModifiedMs: Math.max(Number(d?.lastModifiedMs || 0), Number(e.lastActiveAt || 0)), transcriptFile: '', originDesktopSession: e.originDesktopSession || null, modifiedFiles: Array.isArray(e.lastTurnArtifacts?.files) ? e.lastTurnArtifacts.files : [], _score: scoreCwdMatch(resolvedCwd, cN) + (om ? 100 : 0) };
  }).sort((a, b) => (b._score - a._score) || ((b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))).slice(0, Math.max(1, Math.min(Number(limit) || 10, 30))).map(({ _score, ...i }) => i);
}

export function readMobileSession({ conversationId = '', cwd = '', originDesktopId = '', maxTurns = 12, maxCharsPerTurn = 1200, maxLastReplyChars = 8000 } = {}) {
  const sessions = listMobileSessions({ cwd, originDesktopId, limit: 30 }), targetId = String(conversationId || '').trim();
  if (targetId && !isSafeConvId(targetId)) return { found: false, error: '无效的会话 ID 格式。' };
  const match = targetId ? sessions.find((s) => s.conversationId === targetId || s.conversationId.startsWith(targetId)) || null : sessions[0] || null, resolvedId = match?.conversationId || targetId;
  if (!resolvedId) return { found: false, error: '未找到任何手机飞书端会话记录。' };
  const detail = getDesktopSessionDetail(resolvedId); if (!match && !detail) return { found: false, error: `未找到会话 ${resolvedId} 的本地记录。` };
  const safeId = isSafeConvId(resolvedId) ? resolvedId : '', root = getGeminiRoot(), dirs = [detail?.brainDir, safeId && path.join(root, 'antigravity-cli', 'brain', safeId), safeId && path.join(root, 'antigravity', 'brain', safeId)].filter(Boolean);
  let turns = [], latestReply = detail?.lastAssistantReply && maxLastReplyChars === 8000 ? { text: detail.lastAssistantReply, sourceFile: detail.transcriptFile || '' } : null;
  for (const d of dirs) { if (!turns.length) turns = extractTranscriptTurns(d, { maxTurns, maxCharsPerTurn }); if (!latestReply) latestReply = extractLatestAssistantReply(d, { maxChars: maxLastReplyChars }); if (turns.length && latestReply) break; }
  const resolvedCwd = match?.cwd || detail?.workspace || cwd || os.homedir(), title = match?.title || detail?.title || '(无标题手机会话)', originDesktopSession = match?.originDesktopSession || null, modifiedFiles = match?.modifiedFiles || [];
  const transcriptPath = latestReply?.sourceFile || detail?.transcriptFile || '', lastAssistantReply = latestReply?.text || detail?.lastAssistantReply || '';
  return { found: true, conversationId: resolvedId, title, cwd: resolvedCwd, chatKey: match?.chatKey || '', stepCount: detail?.stepCount || match?.stepCount || 0, lastModifiedTime: detail?.lastModifiedTime || match?.lastModifiedTime || '', lastModifiedMs: detail?.lastModifiedMs || match?.lastModifiedMs || 0, transcriptPath, originDesktopSession, modifiedFiles, turns, lastAssistantReply, cliResumeCommand: buildCliResumeCommand(resolvedCwd, resolvedId), desktopHandoffPrompt: buildDesktopReturnPrompt({ conversationId: resolvedId, cwd: resolvedCwd, title, originDesktopSession, modifiedFiles, turns, lastAssistantReply, transcriptPath }) };
}

export function writeHandoffSnapshot({ conversationId = '', cwd = '', cliResumeCommand = '', desktopHandoffPrompt = '', modifiedFiles = [], originDesktopSession = null } = {}) {
  ensureConfigDir(); const dir = getHandoffsDir(); fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); try { fs.chmodSync(dir, 0o700); } catch {}
  const snapshotPath = path.join(dir, `${String(conversationId || 'session').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'session'}.md`), latestPath = path.join(dir, 'latest.md');
  const content = ['# Feishu Remote → Desktop Handoff Snapshot', '', `- **Generated At**: ${new Date().toISOString()}`, `- **Mobile CLI Session**: \`${conversationId || '-'}\``, `- **Working Directory**: \`${cwd || '-'}\``, originDesktopSession?.id ? `- **Origin Desktop Session**: ${originDesktopSession.title || '(untitled)'} (\`${originDesktopSession.id}\`)` : '', modifiedFiles.length ? `- **Modified Files**: ${modifiedFiles.join(', ')}` : '', '', '## Resume in Terminal (`agy` CLI)', '```bash', cliResumeCommand || buildCliResumeCommand(cwd, conversationId), '```', '', '## Resume in Desktop App', desktopHandoffPrompt || '', ''].join('\n');
  writePrivateFileAtomic(snapshotPath, content); writePrivateFileAtomic(latestPath, content);
  try { for (const old of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'latest.md').map((e) => ({ abs: path.join(dir, e.name), mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs })).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(10)) fs.rmSync(old.abs, { force: true }); } catch {}
  return { latestPath, snapshotPath };
}

export function checkOriginDesktopDrift(origin) {
  if (!origin?.id) return { drifted: false, running: false, detail: null, newSteps: 0 };
  const detail = getDesktopSessionMeta(origin.id); if (!detail) return { drifted: false, running: false, detail: null, newSteps: 0 };
  const baseMod = Math.max(Number(origin.desktopLastModifiedMs || 0), Number(origin.lastNotifiedModifiedMs || 0)), newSteps = Math.max(0, Number(detail.stepCount || 0) - Math.max(Number(origin.desktopStepCount || 0), Number(origin.lastNotifiedStepCount || 0)));
  return { drifted: (baseMod > 0 && Number(detail.lastModifiedMs || 0) > baseMod + 1000) || newSteps > 0, running: Boolean(detail.running), detail, newSteps };
}

export function buildHandoffCard({ session, clipboardResult = null, copiedTarget = '', snapshotPath = '' } = {}) {
  const convId = session?.conversationId || '', cwd = session?.cwd || os.homedir(), origin = session?.originDesktopSession, files = Array.isArray(session?.modifiedFiles) ? session.modifiedFiles : [], cliCmd = session?.cliResumeCommand || buildCliResumeCommand(cwd, convId);
  const lines = [
    `- **手机端会话 ID**：\`${convId ? convId.slice(0, 8) : '-'}\`${convId ? `（\`${convId}\`）` : ''}`, `- **工作目录**：\`${cwd}\``,
    origin?.id && `- **原桌面端对话**：${sanitizeForFeishuMarkdown(origin.title || '(无标题)')}（\`${origin.id.slice(0, 8)}\`）`,
    files.length && `- **本轮修改文件**：${files.slice(0, 5).map((f) => `\`${path.basename(f)}\``).join('、')}${files.length > 5 ? ` 等 ${files.length} 个` : ''}`, '',
    '**方式 1 · 终端直连（100% 完整上下文）：**', '```bash', cliCmd, '```', '', '**方式 2 · 桌面端 App 无感回流：**',
    origin?.id ? '回到桌面端原窗口直接发一句：**「同步一下我刚才在手机上聊的进度」**（将自动调用 `feishu_read_mobile_session` 拉取手机端记录），或点下方按钮复制交接词粘贴发送。' : '回到桌面端窗口可让 AI 调用 `feishu_read_mobile_session` 同步本会话，或点下方按钮复制交接词粘贴发送。',
    ...(clipboardResult ? ['', clipboardResult.ok ? `📋 **剪贴板**：已自动写入「${copiedTarget === 'desktop' ? '桌面交接提示词' : '终端恢复命令'}」（\`${clipboardResult.method}\`），回电脑直接 \`Cmd+V\` 粘贴即可。` : `⚠️ **剪贴板未写入**：${sanitizeForFeishuMarkdown(clipboardResult.error || '当前环境不支持')}（可直接复制上方代码块）`] : []),
    snapshotPath && `💾 **交接快照**：\`${snapshotPath}\``,
  ].filter((x) => typeof x === 'string');
  const buttons = [{ label: '📋 复制终端命令', type: copiedTarget !== 'desktop' ? 'primary' : 'default', value: { cmd: 'handoff_copy', arg: convId, target: 'cli', inplace: true } }, { label: '📋 复制桌面交接词', type: copiedTarget === 'desktop' ? 'primary' : 'default', value: { cmd: 'handoff_copy', arg: convId, target: 'desktop', inplace: true } }, ...(files.length ? [{ label: '🔍 看改动 Diff', value: { cmd: 'turn_diff' } }] : []), { label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } }];
  return buildCard({ title: '💻 交回电脑端继续', template: 'blue', markdown: lines.join('\n'), buttonRows: chunkButtons(buttons, 2), footer: '支持终端 `agy --conversation` 原生续聊，或桌面端通过 MCP 工具无感同步' });
}
