import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureConfigDir, getApprovalsDir } from './config.mjs';
import { readJsonSafe, withFileLock, writePrivateJsonAtomic } from './io-utils.mjs';
import { buildCard, buildSectionedCard, chunkButtons, sanitizeForFeishuMarkdown } from './feishu-cards.mjs';

const ASK_ID_RE = /^ask-[a-z0-9]{4,24}-[a-f0-9]{6,12}$/i;
const VALID_DECISION_STATUS = new Set(['answered', 'cancelled', 'expired']);
const NUMBER_BADGES = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'];
const badgeForIndex = (idx) => NUMBER_BADGES[idx] || `${idx + 1}.`;
const truncateButtonLabel = (raw, maxLen = 14) => {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  return !clean ? '选项' : clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
};

export function assertValidAskId(id) {
  const clean = String(id || '').trim();
  if (!ASK_ID_RE.test(clean)) throw new Error(`Invalid ask-question request id: ${id}`);
  return clean;
}

export function normalizeAskQuestions(rawQuestions) {
  let list = rawQuestions;
  if (typeof rawQuestions === 'string') {
    if (!rawQuestions.trim()) return [];
    try { list = JSON.parse(rawQuestions.trim()); } catch { return []; }
  }
  if (!Array.isArray(list)) return [];
  const normalized = [];
  for (const item of list.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue;
    const question = String(item.question || '').replace(/\r\n/g, '\n').trim();
    const options = (Array.isArray(item.options) ? item.options : []).map((o) => String(o || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8);
    if (question && options.length > 0) normalized.push({ question, options, isMultiSelect: Boolean(item.is_multi_select ?? item.isMultiSelect) });
  }
  return normalized;
}

export function getAskPaths(id) {
  const cleanId = assertValidAskId(id), dir = getApprovalsDir();
  return { reqPath: path.join(dir, `${cleanId}.req.json`), resPath: path.join(dir, `${cleanId}.res.json`), lockPath: path.join(dir, `${cleanId}.lock`) };
}

export function createAskRequest({ questions, cwd = '', chatId = '', openId = '', sessionKey = '', threadRootId = '', timeoutSeconds = 240 }) {
  const normalized = normalizeAskQuestions(questions);
  if (normalized.length === 0) throw new Error('Cannot create ask request without valid questions/options.');
  const id = `ask-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const request = {
    id, questions: normalized, selected: Object.fromEntries(normalized.map((_, idx) => [String(idx), []])),
    cwd: String(cwd || ''), chatId: String(chatId || ''), openId: String(openId || ''), sessionKey: String(sessionKey || ''),
    threadRootId: String(threadRootId || ''), messageId: '', timeoutSeconds: Math.max(30, Math.min(280, Number(timeoutSeconds) || 240)), createdAt: Date.now(),
  };
  ensureConfigDir();
  writePrivateJsonAtomic(getAskPaths(id).reqPath, request);
  return request;
}

export function readAskRequest(id) {
  const parsed = readJsonSafe(getAskPaths(id).reqPath, null);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

export function updateAskRequestMeta(id, patch = {}) {
  const { reqPath, lockPath } = getAskPaths(id);
  return withFileLock(lockPath, () => {
    const existing = readJsonSafe(reqPath, null);
    if (!existing || typeof existing !== 'object') return null;
    const updated = { ...existing, ...patch };
    writePrivateJsonAtomic(reqPath, updated);
    return updated;
  });
}

export function toggleAskSelection(id, qIdx, optIdx) {
  const qi = Number(qIdx), oi = Number(optIdx);
  if (!Number.isInteger(qi) || !Number.isInteger(oi) || qi < 0 || oi < 0) return null;
  const { reqPath, lockPath } = getAskPaths(id);
  return withFileLock(lockPath, () => {
    if (readAskDecision(id)) return null;
    const existing = readJsonSafe(reqPath, null);
    const q = existing?.questions?.[qi];
    if (!q || !Array.isArray(q.options) || oi >= q.options.length) return null;
    const prevSelected = existing.selected && typeof existing.selected === 'object' ? { ...existing.selected } : {};
    const curArr = Array.isArray(prevSelected[String(qi)]) ? prevSelected[String(qi)].filter((n) => Number.isInteger(n) && n >= 0 && n < q.options.length) : [];
    prevSelected[String(qi)] = q.isMultiSelect ? (curArr.includes(oi) ? curArr.filter((n) => n !== oi) : [...curArr, oi].sort((a, b) => a - b)) : [oi];
    const updated = { ...existing, selected: prevSelected };
    writePrivateJsonAtomic(reqPath, updated);
    return updated;
  });
}

export function resolveSelectedAnswers(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : [], selected = request?.selected && typeof request.selected === 'object' ? request.selected : {};
  const answers = [];
  let missingIndex = -1;
  questions.forEach((q, qIdx) => {
    const idxs = Array.isArray(selected[String(qIdx)]) ? selected[String(qIdx)] : [];
    const chosen = idxs.map((oi) => q.options?.[oi]).filter((t) => typeof t === 'string' && t.trim().length > 0);
    if (chosen.length === 0 && missingIndex === -1) missingIndex = qIdx;
    answers.push({ question: q.question, isMultiSelect: Boolean(q.isMultiSelect), selectedIndices: idxs, selectedOptions: chosen });
  });
  return { complete: questions.length > 0 && missingIndex === -1, missingIndex, answers };
}

export function tryWriteAskDecisionExclusive(id, { status, answers = [], decidedBy = '' } = {}) {
  const normalizedStatus = String(status || '').trim().toLowerCase();
  if (!VALID_DECISION_STATUS.has(normalizedStatus)) throw new Error(`Invalid ask decision status: ${status}`);
  ensureConfigDir();
  const { resPath } = getAskPaths(id), dir = path.dirname(resPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  const record = { id: assertValidAskId(id), status: normalizedStatus, answers: Array.isArray(answers) ? answers : [], decidedBy: String(decidedBy || ''), decidedAt: Date.now() };
  try {
    fs.writeFileSync(resPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { fs.chmodSync(resPath, 0o600); } catch {}
    return { written: true, record, existing: null };
  } catch (err) {
    if (err?.code === 'EEXIST') return { written: false, record: null, existing: readAskDecision(id) };
    throw err;
  }
}

export function readAskDecision(id) {
  const parsed = readJsonSafe(getAskPaths(id).resPath, null);
  return parsed && VALID_DECISION_STATUS.has(String(parsed.status || '')) ? parsed : null;
}

export async function waitForAskDecision(id, { timeoutMs = 240_000, pollMs = 300 } = {}) {
  const { pollForDecision } = await import('./io-utils.mjs'), { resPath } = getAskPaths(id);
  const fmt = (r) => ({ decided: r.status === 'answered', cancelled: r.status === 'cancelled', timedOut: r.status === 'expired', status: r.status, answers: Array.isArray(r.answers) ? r.answers : [], decidedBy: r.decidedBy || '' });
  return pollForDecision(
    path.dirname(resPath), path.basename(resPath),
    () => { const r = readAskDecision(id); return r ? fmt(r) : null; },
    () => { const claim = tryWriteAskDecisionExclusive(id, { status: 'expired', answers: [], decidedBy: '' }); return !claim.written && claim.existing ? fmt(claim.existing) : { decided: false, cancelled: false, timedOut: true, status: 'expired', answers: [], decidedBy: '' }; },
    { timeoutMs: Math.max(50, Number(timeoutMs) || 240_000), pollMs: Math.max(30, Math.min(1000, Number(pollMs) || 300)) },
  );
}

export function formatAskHookReason(request, outcome) {
  const timeoutSec = Math.max(30, Number(request?.timeoutSeconds) || 240);
  if (outcome?.status === 'answered' && Array.isArray(outcome.answers) && outcome.answers.length > 0) {
    return ['[Feishu Interactive Question Answered] The user selected their answer(s) via the Feishu interactive card (do NOT call ask_question again for these questions; proceed directly using these confirmed choices):', ...outcome.answers.map((a, idx) => `Q${idx + 1}: ${a.question}\nA${idx + 1}: ${Array.isArray(a.selectedOptions) ? a.selectedOptions.join(' | ') : ''}`)].join('\n');
  }
  if (outcome?.status === 'cancelled') return '[Feishu Interactive Question Cancelled] The user chose to reply in plain text instead of clicking card options. Do NOT call ask_question again; briefly list the pending options in plain text and wait for the user\'s text reply.';
  return `[Feishu Interactive Question Timed Out] No option was clicked within ${timeoutSec}s. Do NOT treat timeout as consent or proceed with destructive/remote actions; summarize the pending question(s) and options in plain text and wait for the user's reply.`;
}

export function buildAskQuestionCard({ request, status = 'pending', decidedBy = '', answers = null } = {}) {
  const req = request || {}, questions = Array.isArray(req.questions) ? req.questions : [];
  const resolved = answers ? { answers } : resolveSelectedAnswers(req), timeoutSec = Math.max(30, Number(req.timeoutSeconds) || 240);
  if (status === 'answered') {
    const lines = resolved.answers.flatMap((ans, idx) => [`${resolved.answers.length > 1 ? `**${idx + 1}. ` : '**'}${sanitizeForFeishuMarkdown(ans.question)}**`, `- 已选：${Array.isArray(ans.selectedOptions) && ans.selectedOptions.length > 0 ? ans.selectedOptions.map((o) => `\`${sanitizeForFeishuMarkdown(o)}\``).join('、') : '—'}`]);
    if (decidedBy) lines.push('', `操作人：\`${sanitizeForFeishuMarkdown(decidedBy)}\``);
    return buildCard({ title: '✅ 已提交你的选择', template: 'green', markdown: lines.join('\n'), footer: '已回传给 Antigravity，正在按你的选择继续执行…' });
  }
  if (status === 'cancelled' || status === 'expired') {
    const isCancel = status === 'cancelled';
    const lines = [isCancel ? '你已选择改用文字回复。请在当前对话/话题直接发送你的决定或序号：' : `超过 \`${timeoutSec}s\` 未点击任何选项，已停止等待（未视为默认确认）：`, '', ...questions.flatMap((q, idx) => [`**${idx + 1}. ${sanitizeForFeishuMarkdown(q.question)}**`, ...q.options.map((opt, oi) => `- ${oi + 1}) ${sanitizeForFeishuMarkdown(opt)}`)])];
    return buildCard({ title: isCancel ? '💬 已切换为文字回复' : '⏱️ 选项等待已超时', template: isCancel ? 'grey' : 'orange', markdown: lines.join('\n'), footer: isCancel ? '模型将在总结选项后停止本轮，等待你发送文字指令' : '可在飞书直接文字回复你的选择继续对话' });
  }
  if (questions.length === 1 && !questions[0].isMultiSelect) {
    const q = questions[0];
    return buildCard({
      title: '❓ 请选择确认', template: 'wathet',
      markdown: [`**${sanitizeForFeishuMarkdown(q.question)}**`, '', ...q.options.map((opt, idx) => `${badgeForIndex(idx)} ${sanitizeForFeishuMarkdown(opt)}`), '', `_请在 \`${timeoutSec}s\` 内点击下方对应按钮确认（点击即提交）：_`].join('\n'),
      buttonRows: [...chunkButtons(q.options.map((opt, oi) => ({ label: `${badgeForIndex(oi)} ${truncateButtonLabel(opt, 14)}`, type: oi === 0 ? 'primary' : 'default', value: { cmd: 'ask_pick', arg: req.id, q: 0, o: oi, submit: true, inplace: true } })), 2), [{ label: '💬 改用文字回复', value: { cmd: 'ask_cancel', arg: req.id, inplace: true } }]],
      footer: '点选上方任一选项会立即提交给 Antigravity 继续执行',
    });
  }
  const selected = req.selected && typeof req.selected === 'object' ? req.selected : {};
  const sections = questions.map((q, qIdx) => {
    const chosenSet = new Set(Array.isArray(selected[String(qIdx)]) ? selected[String(qIdx)] : []);
    return {
      markdown: [`**${qIdx + 1}. ${sanitizeForFeishuMarkdown(q.question)}**${q.isMultiSelect ? '（可多选）' : '（单选）'}`, ...q.options.map((opt, oi) => `- ${chosenSet.has(oi) ? '✅ ' : ''}${badgeForIndex(oi)} ${sanitizeForFeishuMarkdown(opt)}`)].join('\n'),
      divider: qIdx > 0,
      rows: chunkButtons(q.options.map((opt, oi) => ({ label: `${chosenSet.has(oi) ? '✅ ' : ''}${badgeForIndex(oi)} ${truncateButtonLabel(opt, 12)}`, type: chosenSet.has(oi) ? 'primary' : 'default', value: { cmd: 'ask_pick', arg: req.id, q: qIdx, o: oi, inplace: true } })), 2),
    };
  });
  sections.push({ divider: true, rows: [[{ label: '✅ 确认提交选择', type: 'primary', value: { cmd: 'ask_submit', arg: req.id, inplace: true } }, { label: '💬 改用文字回复', value: { cmd: 'ask_cancel', arg: req.id, inplace: true } }]] });
  return buildSectionedCard({ title: '❓ 请确认以下选项', template: 'wathet', markdown: `请在 \`${timeoutSec}s\` 内先点选各题选项，然后点击底部「✅ 确认提交选择」：`, sections, footer: '每题至少选 1 项后即可提交给 Antigravity 继续执行' });
}
