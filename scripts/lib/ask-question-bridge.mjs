import crypto from 'node:crypto';
import path from 'node:path';
import { ensureConfigDir, getApprovalsDir } from './config.mjs';
import { pollForDecision, readJsonSafe, withFileLock, writeExclusiveJson, writePrivateJsonAtomic } from './io-utils.mjs';
import { buildCard, buildSectionedCard, chunkButtons, sanitizeForFeishuMarkdown } from './card-primitives.mjs';

const ASK_ID_RE = /^ask-[a-z0-9]{4,24}-[a-f0-9]{6,12}$/i;
const VALID_STATUS = new Set(['answered', 'cancelled', 'expired']);
const BADGES = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'];
const badge = (i) => BADGES[i] || `${i + 1}.`;
const clipLbl = (raw, n = 14) => { const c = String(raw || '').replace(/\s+/g, ' ').trim(); return !c ? '选项' : c.length <= n ? c : `${c.slice(0, n - 1)}…`; };

export const assertValidAskId = (id) => { const c = String(id || '').trim(); if (!ASK_ID_RE.test(c)) throw new Error(`Invalid ask-question request id: ${id}`); return c; };

export function normalizeAskQuestions(raw) {
  let list = raw;
  if (typeof raw === 'string') { if (!raw.trim()) return []; try { list = JSON.parse(raw.trim()); } catch { return []; } }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue;
    const question = String(item.question || '').replace(/\r\n/g, '\n').trim();
    const options = (Array.isArray(item.options) ? item.options : []).map((o) => String(o || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8);
    if (question && options.length) out.push({ question, options, isMultiSelect: Boolean(item.is_multi_select ?? item.isMultiSelect) });
  }
  return out;
}

export function getAskPaths(id) {
  const c = assertValidAskId(id), dir = getApprovalsDir();
  return { reqPath: path.join(dir, `${c}.req.json`), resPath: path.join(dir, `${c}.res.json`), lockPath: path.join(dir, `${c}.lock`) };
}

export function createAskRequest({ questions, cwd = '', chatId = '', openId = '', sessionKey = '', threadRootId = '', timeoutSeconds = 240 }) {
  const norm = normalizeAskQuestions(questions);
  if (!norm.length) throw new Error('Cannot create ask request without valid questions/options.');
  const id = `ask-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const req = { id, questions: norm, selected: Object.fromEntries(norm.map((_, i) => [String(i), []])), cwd: String(cwd || ''), chatId: String(chatId || ''), openId: String(openId || ''), sessionKey: String(sessionKey || ''), threadRootId: String(threadRootId || ''), messageId: '', timeoutSeconds: Math.max(30, Math.min(280, Number(timeoutSeconds) || 240)), createdAt: Date.now() };
  ensureConfigDir();
  writePrivateJsonAtomic(getAskPaths(id).reqPath, req);
  return req;
}

export const readAskRequest = (id) => { const p = readJsonSafe(getAskPaths(id).reqPath, null); return p && typeof p === 'object' ? p : null; };
export const readAskDecision = (id) => { const p = readJsonSafe(getAskPaths(id).resPath, null); return p && VALID_STATUS.has(String(p.status || '')) ? p : null; };

export function updateAskRequestMeta(id, patch = {}) {
  const { reqPath, lockPath } = getAskPaths(id);
  return withFileLock(lockPath, () => {
    const ex = readJsonSafe(reqPath, null);
    if (!ex || typeof ex !== 'object') return null;
    const upd = { ...ex, ...patch };
    writePrivateJsonAtomic(reqPath, upd);
    return upd;
  });
}

export function toggleAskSelection(id, qIdx, optIdx) {
  const qi = Number(qIdx), oi = Number(optIdx);
  if (!Number.isInteger(qi) || !Number.isInteger(oi) || qi < 0 || oi < 0) return null;
  const { reqPath, lockPath } = getAskPaths(id);
  return withFileLock(lockPath, () => {
    if (readAskDecision(id)) return null;
    const ex = readJsonSafe(reqPath, null), q = ex?.questions?.[qi];
    if (!q || !Array.isArray(q.options) || oi >= q.options.length) return null;
    const sel = ex.selected && typeof ex.selected === 'object' ? { ...ex.selected } : {};
    const cur = Array.isArray(sel[String(qi)]) ? sel[String(qi)].filter((n) => Number.isInteger(n) && n >= 0 && n < q.options.length) : [];
    sel[String(qi)] = q.isMultiSelect ? (cur.includes(oi) ? cur.filter((n) => n !== oi) : [...cur, oi].sort((a, b) => a - b)) : [oi];
    const upd = { ...ex, selected: sel };
    writePrivateJsonAtomic(reqPath, upd);
    return upd;
  });
}

export function resolveSelectedAnswers(request) {
  const qs = Array.isArray(request?.questions) ? request.questions : [], sel = request?.selected && typeof request.selected === 'object' ? request.selected : {};
  const answers = [];
  let missingIndex = -1;
  qs.forEach((q, qi) => {
    const idxs = Array.isArray(sel[String(qi)]) ? sel[String(qi)] : [];
    const chosen = idxs.map((oi) => q.options?.[oi]).filter((t) => typeof t === 'string' && t.trim().length > 0);
    if (!chosen.length && missingIndex === -1) missingIndex = qi;
    answers.push({ question: q.question, isMultiSelect: Boolean(q.isMultiSelect), selectedIndices: idxs, selectedOptions: chosen });
  });
  return { complete: qs.length > 0 && missingIndex === -1, missingIndex, answers };
}

export function tryWriteAskDecisionExclusive(id, { status, answers = [], decidedBy = '' } = {}) {
  const norm = String(status || '').trim().toLowerCase();
  if (!VALID_STATUS.has(norm)) throw new Error(`Invalid ask decision status: ${status}`);
  ensureConfigDir();
  const record = { id: assertValidAskId(id), status: norm, answers: Array.isArray(answers) ? answers : [], decidedBy: String(decidedBy || ''), decidedAt: Date.now() };
  const res = writeExclusiveJson(getAskPaths(id).resPath, record);
  return res?.written ? { written: true, record, existing: null } : { written: false, record: null, existing: readAskDecision(id) };
}

export async function waitForAskDecision(id, { timeoutMs = 240_000, pollMs = 300 } = {}) {
  const { resPath } = getAskPaths(id);
  const fmt = (r) => ({ decided: r.status === 'answered', cancelled: r.status === 'cancelled', timedOut: r.status === 'expired', status: r.status, answers: Array.isArray(r.answers) ? r.answers : [], decidedBy: r.decidedBy || '' });
  const readDirect = () => { const p = readJsonSafe(resPath, null); return p && VALID_STATUS.has(String(p.status || '')) ? fmt(p) : null; };
  return pollForDecision(
    path.dirname(resPath), path.basename(resPath), readDirect,
    () => { const c = tryWriteAskDecisionExclusive(id, { status: 'expired', answers: [], decidedBy: '' }); return !c.written && c.existing ? fmt(c.existing) : { decided: false, cancelled: false, timedOut: true, status: 'expired', answers: [], decidedBy: '' }; },
    { timeoutMs: Math.max(50, Number(timeoutMs) || 240_000), pollMs: Math.max(30, Math.min(1000, Number(pollMs) || 300)) },
  );
}

export function formatAskHookReason(request, outcome) {
  const sec = Math.max(30, Number(request?.timeoutSeconds) || 240);
  if (outcome?.status === 'answered' && outcome.answers?.length) {
    return ['[Feishu Interactive Question Answered] The user selected their answer(s) via the Feishu interactive card (do NOT call ask_question again for these questions; proceed directly using these confirmed choices):', ...outcome.answers.map((a, i) => `Q${i + 1}: ${a.question}\nA${i + 1}: ${Array.isArray(a.selectedOptions) ? a.selectedOptions.join(' | ') : ''}`)].join('\n');
  }
  return outcome?.status === 'cancelled'
    ? '[Feishu Interactive Question Cancelled] The user chose to reply in plain text instead of clicking card options. Do NOT call ask_question again; briefly list the pending options in plain text and wait for the user\'s text reply.'
    : `[Feishu Interactive Question Timed Out] No option was clicked within ${sec}s. Do NOT treat timeout as consent or proceed with destructive/remote actions; summarize the pending question(s) and options in plain text and wait for the user's reply.`;
}

export function buildAskQuestionCard({ request, status = 'pending', decidedBy = '', answers = null } = {}) {
  const req = request || {}, qs = Array.isArray(req.questions) ? req.questions : [], resolved = answers ? { answers } : resolveSelectedAnswers(req), sec = Math.max(30, Number(req.timeoutSeconds) || 240);
  if (status === 'answered') {
    const lines = resolved.answers.flatMap((a, i) => [`${resolved.answers.length > 1 ? `**${i + 1}. ` : '**'}${sanitizeForFeishuMarkdown(a.question)}**`, `- 已选：${a.selectedOptions?.length ? a.selectedOptions.map((o) => `\`${sanitizeForFeishuMarkdown(o)}\``).join('、') : '—'}`]);
    if (decidedBy) lines.push('', `操作人：\`${sanitizeForFeishuMarkdown(decidedBy)}\``);
    return buildCard({ title: '✅ 已提交你的选择', template: 'green', markdown: lines.join('\n'), footer: '已回传给 Antigravity，正在按你的选择继续执行…' });
  }
  if (status === 'cancelled' || status === 'expired') {
    const isCancel = status === 'cancelled';
    const lines = [isCancel ? '你已选择改用文字回复。请在当前对话/话题直接发送你的决定或序号：' : `超过 \`${sec}s\` 未点击任何选项，已停止等待（未视为默认确认）：`, '', ...qs.flatMap((q, i) => [`**${i + 1}. ${sanitizeForFeishuMarkdown(q.question)}**`, ...q.options.map((o, oi) => `- ${oi + 1}) ${sanitizeForFeishuMarkdown(o)}`)])];
    return buildCard({ title: isCancel ? '💬 已切换为文字回复' : '⏱️ 选项等待已超时', template: isCancel ? 'grey' : 'orange', markdown: lines.join('\n'), footer: isCancel ? '模型将在总结选项后停止本轮，等待你发送文字指令' : '可在飞书直接文字回复你的选择继续对话' });
  }
  if (qs.length === 1 && !qs[0].isMultiSelect) {
    const q = qs[0];
    return buildCard({
      title: '❓ 请选择确认', template: 'wathet',
      markdown: [`**${sanitizeForFeishuMarkdown(q.question)}**`, '', ...q.options.map((o, i) => `${badge(i)} ${sanitizeForFeishuMarkdown(o)}`), '', `_请在 \`${sec}s\` 内点击下方对应按钮确认（点击即提交）：_`].join('\n'),
      buttonRows: [...chunkButtons(q.options.map((o, oi) => ({ label: `${badge(oi)} ${clipLbl(o, 14)}`, type: oi === 0 ? 'primary' : 'default', value: { cmd: 'ask_pick', arg: req.id, q: 0, o: oi, submit: true, inplace: true } })), 2), [{ label: '💬 改用文字回复', value: { cmd: 'ask_cancel', arg: req.id, inplace: true } }]],
      footer: '点选上方任一选项会立即提交给 Antigravity 继续执行',
    });
  }
  const sel = req.selected && typeof req.selected === 'object' ? req.selected : {};
  const sections = qs.map((q, qi) => {
    const chosen = new Set(Array.isArray(sel[String(qi)]) ? sel[String(qi)] : []);
    return {
      markdown: [`**${qi + 1}. ${sanitizeForFeishuMarkdown(q.question)}**${q.isMultiSelect ? '（可多选）' : '（单选）'}`, ...q.options.map((o, oi) => `- ${chosen.has(oi) ? '✅ ' : ''}${badge(oi)} ${sanitizeForFeishuMarkdown(o)}`)].join('\n'),
      divider: qi > 0,
      rows: chunkButtons(q.options.map((o, oi) => ({ label: `${chosen.has(oi) ? '✅ ' : ''}${badge(oi)} ${clipLbl(o, 12)}`, type: chosen.has(oi) ? 'primary' : 'default', value: { cmd: 'ask_pick', arg: req.id, q: qi, o: oi, inplace: true } })), 2),
    };
  });
  sections.push({ divider: true, rows: [[{ label: '✅ 确认提交选择', type: 'primary', value: { cmd: 'ask_submit', arg: req.id, inplace: true } }, { label: '💬 改用文字回复', value: { cmd: 'ask_cancel', arg: req.id, inplace: true } }]] });
  return buildSectionedCard({ title: '❓ 请确认以下选项', template: 'wathet', markdown: `请在 \`${sec}s\` 内先点选各题选项，然后点击底部「✅ 确认提交选择」：`, sections, footer: '每题至少选 1 项后即可提交给 Antigravity 继续执行' });
}
