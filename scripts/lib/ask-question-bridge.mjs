import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureConfigDir, getApprovalsDir } from './config.mjs';
import { withFileLock, writePrivateJsonAtomic } from './io-utils.mjs';
import {
  buildCard,
  buildSectionedCard,
  chunkButtons,
  sanitizeForFeishuMarkdown,
} from './feishu-cards.mjs';

const ASK_ID_RE = /^ask-[a-z0-9]{4,24}-[a-f0-9]{6,12}$/i;
const VALID_DECISION_STATUS = new Set(['answered', 'cancelled', 'expired']);
const NUMBER_BADGES = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣'];

function badgeForIndex(idx) {
  return NUMBER_BADGES[idx] || `${idx + 1}.`;
}

function truncateButtonLabel(raw, maxLen = 14) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '选项';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Validate ask-question request identifier to prevent path traversal.
 */
export function assertValidAskId(id) {
  const clean = String(id || '').trim();
  if (!ASK_ID_RE.test(clean)) {
    throw new Error(`Invalid ask-question request id: ${id}`);
  }
  return clean;
}

/**
 * Normalize `ask_question` payload (`questions` array or JSON string) into a bounded array.
 */
export function normalizeAskQuestions(rawQuestions) {
  let list = rawQuestions;
  if (typeof rawQuestions === 'string') {
    const trimmed = rawQuestions.trim();
    if (!trimmed) return [];
    try {
      list = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];

  const normalized = [];
  for (const item of list.slice(0, 5)) {
    if (!item || typeof item !== 'object') continue;
    const question = String(item.question || '').replace(/\r\n/g, '\n').trim();
    if (!question) continue;
    const rawOpts = Array.isArray(item.options) ? item.options : [];
    const options = rawOpts
      .map((o) => String(o || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 8);
    if (options.length === 0) continue;
    normalized.push({
      question,
      options,
      isMultiSelect: Boolean(item.is_multi_select ?? item.isMultiSelect),
    });
  }
  return normalized;
}

export function getAskPaths(id) {
  const cleanId = assertValidAskId(id);
  const dir = getApprovalsDir();
  return {
    reqPath: path.join(dir, `${cleanId}.req.json`),
    resPath: path.join(dir, `${cleanId}.res.json`),
    lockPath: path.join(dir, `${cleanId}.lock`),
  };
}

/**
 * Create a persisted pending `ask_question` request file with `0700`/`0600` permissions.
 */
export function createAskRequest({
  questions,
  cwd = '',
  chatId = '',
  openId = '',
  sessionKey = '',
  threadRootId = '',
  timeoutSeconds = 240,
}) {
  const normalized = normalizeAskQuestions(questions);
  if (normalized.length === 0) {
    throw new Error('Cannot create ask request without valid questions/options.');
  }
  const id = `ask-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const clampedTimeout = Math.max(30, Math.min(280, Number(timeoutSeconds) || 240));
  const selected = {};
  normalized.forEach((_, idx) => {
    selected[String(idx)] = [];
  });
  const request = {
    id,
    questions: normalized,
    selected,
    cwd: String(cwd || ''),
    chatId: String(chatId || ''),
    openId: String(openId || ''),
    sessionKey: String(sessionKey || ''),
    threadRootId: String(threadRootId || ''),
    messageId: '',
    timeoutSeconds: clampedTimeout,
    createdAt: Date.now(),
  };
  ensureConfigDir();
  const { reqPath } = getAskPaths(id);
  writePrivateJsonAtomic(reqPath, request);
  return request;
}

export function readAskRequest(id) {
  try {
    const { reqPath } = getAskPaths(id);
    if (!fs.existsSync(reqPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function updateAskRequestMeta(id, patch = {}) {
  const { reqPath, lockPath } = getAskPaths(id);
  return withFileLock(lockPath, () => {
    if (!fs.existsSync(reqPath)) return null;
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
    } catch {
      existing = null;
    }
    if (!existing || typeof existing !== 'object') return null;
    const updated = { ...existing, ...patch };
    writePrivateJsonAtomic(reqPath, updated);
    return updated;
  });
}

/**
 * Toggle (multi-select) or replace (single-select) one option index for a question under file lock.
 */
export function toggleAskSelection(id, qIdx, optIdx) {
  const qi = Number(qIdx);
  const oi = Number(optIdx);
  if (!Number.isInteger(qi) || !Number.isInteger(oi) || qi < 0 || oi < 0) {
    return null;
  }
  const { reqPath, lockPath } = getAskPaths(id);
  return withFileLock(lockPath, () => {
    if (!fs.existsSync(reqPath)) return null;
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(reqPath, 'utf8'));
    } catch {
      return null;
    }
    const questions = Array.isArray(existing?.questions) ? existing.questions : [];
    const q = questions[qi];
    if (!q || !Array.isArray(q.options) || oi >= q.options.length) return null;

    const prevSelected = existing.selected && typeof existing.selected === 'object'
      ? { ...existing.selected }
      : {};
    const curArr = Array.isArray(prevSelected[String(qi)])
      ? prevSelected[String(qi)].filter((n) => Number.isInteger(n) && n >= 0 && n < q.options.length)
      : [];

    let nextArr;
    if (q.isMultiSelect) {
      if (curArr.includes(oi)) {
        nextArr = curArr.filter((n) => n !== oi);
      } else {
        nextArr = [...curArr, oi].sort((a, b) => a - b);
      }
    } else {
      nextArr = [oi];
    }

    prevSelected[String(qi)] = nextArr;
    const updated = { ...existing, selected: prevSelected };
    writePrivateJsonAtomic(reqPath, updated);
    return updated;
  });
}

/**
 * Resolve human-readable selected options for every question in a request.
 */
export function resolveSelectedAnswers(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  const selected = request?.selected && typeof request.selected === 'object' ? request.selected : {};
  const answers = [];
  let missingIndex = -1;

  questions.forEach((q, qIdx) => {
    const idxs = Array.isArray(selected[String(qIdx)]) ? selected[String(qIdx)] : [];
    const chosen = idxs
      .map((oi) => q.options?.[oi])
      .filter((txt) => typeof txt === 'string' && txt.trim().length > 0);
    if (chosen.length === 0 && missingIndex === -1) {
      missingIndex = qIdx;
    }
    answers.push({
      question: q.question,
      isMultiSelect: Boolean(q.isMultiSelect),
      selectedIndices: idxs,
      selectedOptions: chosen,
    });
  });

  return {
    complete: questions.length > 0 && missingIndex === -1,
    missingIndex,
    answers,
  };
}

/**
 * Atomically claim the final outcome of an ask-question request via `O_EXCL` (`flag: 'wx'`).
 */
export function tryWriteAskDecisionExclusive(id, { status, answers = [], decidedBy = '' } = {}) {
  const normalizedStatus = String(status || '').trim().toLowerCase();
  if (!VALID_DECISION_STATUS.has(normalizedStatus)) {
    throw new Error(`Invalid ask decision status: ${status}`);
  }
  ensureConfigDir();
  const { resPath } = getAskPaths(id);
  const dir = path.dirname(resPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Ignore on unsupported FS
  }

  const record = {
    id: assertValidAskId(id),
    status: normalizedStatus,
    answers: Array.isArray(answers) ? answers : [],
    decidedBy: String(decidedBy || ''),
    decidedAt: Date.now(),
  };

  try {
    fs.writeFileSync(resPath, `${JSON.stringify(record, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    try {
      fs.chmodSync(resPath, 0o600);
    } catch {
      // Ignore
    }
    return { written: true, record, existing: null };
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return { written: false, record: null, existing: readAskDecision(id) };
    }
    throw err;
  }
}

export function readAskDecision(id) {
  try {
    const { resPath } = getAskPaths(id);
    if (!fs.existsSync(resPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(resPath, 'utf8'));
    if (!parsed || !VALID_DECISION_STATUS.has(String(parsed.status || ''))) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function waitForAskDecision(id, { timeoutMs = 240_000, pollMs = 300 } = {}) {
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 240_000);
  const interval = Math.max(30, Math.min(1000, Number(pollMs) || 300));

  while (true) {
    const res = readAskDecision(id);
    if (res) {
      return {
        decided: res.status === 'answered',
        cancelled: res.status === 'cancelled',
        timedOut: res.status === 'expired',
        status: res.status,
        answers: Array.isArray(res.answers) ? res.answers : [],
        decidedBy: res.decidedBy || '',
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      const claim = tryWriteAskDecisionExclusive(id, {
        status: 'expired',
        answers: [],
        decidedBy: '',
      });
      if (!claim.written && claim.existing) {
        return {
          decided: claim.existing.status === 'answered',
          cancelled: claim.existing.status === 'cancelled',
          timedOut: claim.existing.status === 'expired',
          status: claim.existing.status,
          answers: Array.isArray(claim.existing.answers) ? claim.existing.answers : [],
          decidedBy: claim.existing.decidedBy || '',
        };
      }
      return {
        decided: false,
        cancelled: false,
        timedOut: true,
        status: 'expired',
        answers: [],
        decidedBy: '',
      };
    }

    await new Promise((resolve) => setTimeout(resolve, Math.min(interval, remaining)));
  }
}

/**
 * Format the PreToolUse hook deny reason carrying the user's confirmed Feishu selection(s) back to the model.
 */
export function formatAskHookReason(request, outcome) {
  const timeoutSec = Math.max(30, Number(request?.timeoutSeconds) || 240);
  if (outcome?.status === 'answered' && Array.isArray(outcome.answers) && outcome.answers.length > 0) {
    const qaLines = outcome.answers.map((ans, idx) => {
      const chosen = Array.isArray(ans.selectedOptions) ? ans.selectedOptions.join(' | ') : '';
      return `Q${idx + 1}: ${ans.question}\nA${idx + 1}: ${chosen}`;
    });
    return [
      '[Feishu Interactive Question Answered] The user selected their answer(s) via the Feishu interactive card (do NOT call ask_question again for these questions; proceed directly using these confirmed choices):',
      ...qaLines,
    ].join('\n');
  }
  if (outcome?.status === 'cancelled') {
    return '[Feishu Interactive Question Cancelled] The user chose to reply in plain text instead of clicking card options. Do NOT call ask_question again; briefly list the pending options in plain text and wait for the user\'s text reply.';
  }
  return `[Feishu Interactive Question Timed Out] No option was clicked within ${timeoutSec}s. Do NOT treat timeout as consent or proceed with destructive/remote actions; summarize the pending question(s) and options in plain text and wait for the user's reply.`;
}

/**
 * Build an interactive Feishu card for pending, answered, cancelled, or expired `ask_question` prompts.
 */
export function buildAskQuestionCard({
  request,
  status = 'pending',
  decidedBy = '',
  answers = null,
} = {}) {
  const req = request || {};
  const questions = Array.isArray(req.questions) ? req.questions : [];
  const resolved = answers ? { answers } : resolveSelectedAnswers(req);
  const timeoutSec = Math.max(30, Number(req.timeoutSeconds) || 240);

  if (status === 'answered') {
    const lines = [];
    resolved.answers.forEach((ans, idx) => {
      const prefix = resolved.answers.length > 1 ? `**${idx + 1}. ` : '**';
      const chosen = Array.isArray(ans.selectedOptions) && ans.selectedOptions.length > 0
        ? ans.selectedOptions.map((o) => `\`${sanitizeForFeishuMarkdown(o)}\``).join('、')
        : '—';
      lines.push(`${prefix}${sanitizeForFeishuMarkdown(ans.question)}**`);
      lines.push(`- 已选：${chosen}`);
    });
    if (decidedBy) {
      lines.push('', `操作人：\`${sanitizeForFeishuMarkdown(decidedBy)}\``);
    }
    return buildCard({
      title: '✅ 已提交你的选择',
      template: 'green',
      markdown: lines.join('\n'),
      footer: '已回传给 Antigravity，正在按你的选择继续执行…',
    });
  }

  if (status === 'cancelled') {
    const lines = [
      '你已选择改用文字回复。请在当前对话/话题直接发送你的决定或序号：',
      '',
    ];
    questions.forEach((q, idx) => {
      lines.push(`**${idx + 1}. ${sanitizeForFeishuMarkdown(q.question)}**`);
      q.options.forEach((opt, oi) => {
        lines.push(`- ${oi + 1}) ${sanitizeForFeishuMarkdown(opt)}`);
      });
    });
    return buildCard({
      title: '💬 已切换为文字回复',
      template: 'grey',
      markdown: lines.join('\n'),
      footer: '模型将在总结选项后停止本轮，等待你发送文字指令',
    });
  }

  if (status === 'expired') {
    const lines = [
      `超过 \`${timeoutSec}s\` 未点击任何选项，已停止等待（未视为默认确认）：`,
      '',
    ];
    questions.forEach((q, idx) => {
      lines.push(`**${idx + 1}. ${sanitizeForFeishuMarkdown(q.question)}**`);
      q.options.forEach((opt, oi) => {
        lines.push(`- ${oi + 1}) ${sanitizeForFeishuMarkdown(opt)}`);
      });
    });
    return buildCard({
      title: '⏱️ 选项等待已超时',
      template: 'orange',
      markdown: lines.join('\n'),
      footer: '可在飞书直接文字回复你的选择继续对话',
    });
  }

  // Pending state: single question + single select -> 1-tap submit card
  if (questions.length === 1 && !questions[0].isMultiSelect) {
    const q = questions[0];
    const lines = [
      `**${sanitizeForFeishuMarkdown(q.question)}**`,
      '',
      ...q.options.map((opt, idx) => `${badgeForIndex(idx)} ${sanitizeForFeishuMarkdown(opt)}`),
      '',
      `_请在 \`${timeoutSec}s\` 内点击下方对应按钮确认（点击即提交）：_`,
    ];
    const optionButtons = q.options.map((opt, optIdx) => ({
      label: `${badgeForIndex(optIdx)} ${truncateButtonLabel(opt, 14)}`,
      type: optIdx === 0 ? 'primary' : 'default',
      value: {
        cmd: 'ask_pick',
        arg: req.id,
        q: 0,
        o: optIdx,
        submit: true,
        inplace: true,
      },
    }));
    const buttonRows = [
      ...chunkButtons(optionButtons, 2),
      [{ label: '💬 改用文字回复', value: { cmd: 'ask_cancel', arg: req.id, inplace: true } }],
    ];
    return buildCard({
      title: '❓ 请选择确认',
      template: 'wathet',
      markdown: lines.join('\n'),
      buttonRows,
      footer: '点选上方任一选项会立即提交给 Antigravity 继续执行',
    });
  }

  // Pending state: multi-question or multi-select -> sectioned toggle + submit card
  const selected = req.selected && typeof req.selected === 'object' ? req.selected : {};
  const sections = questions.map((q, qIdx) => {
    const chosenSet = new Set(Array.isArray(selected[String(qIdx)]) ? selected[String(qIdx)] : []);
    const modeTag = q.isMultiSelect ? '（可多选）' : '（单选）';
    const qLines = [
      `**${qIdx + 1}. ${sanitizeForFeishuMarkdown(q.question)}**${modeTag}`,
      ...q.options.map((opt, oi) => {
        const mark = chosenSet.has(oi) ? '✅ ' : '';
        return `- ${mark}${badgeForIndex(oi)} ${sanitizeForFeishuMarkdown(opt)}`;
      }),
    ];
    const buttons = q.options.map((opt, oi) => {
      const isPicked = chosenSet.has(oi);
      return {
        label: `${isPicked ? '✅ ' : ''}${badgeForIndex(oi)} ${truncateButtonLabel(opt, 12)}`,
        type: isPicked ? 'primary' : 'default',
        value: {
          cmd: 'ask_pick',
          arg: req.id,
          q: qIdx,
          o: oi,
          inplace: true,
        },
      };
    });
    return {
      markdown: qLines.join('\n'),
      divider: qIdx > 0,
      rows: chunkButtons(buttons, 2),
    };
  });

  sections.push({
    divider: true,
    rows: [[
      { label: '✅ 确认提交选择', type: 'primary', value: { cmd: 'ask_submit', arg: req.id, inplace: true } },
      { label: '💬 改用文字回复', value: { cmd: 'ask_cancel', arg: req.id, inplace: true } },
    ]],
  });

  return buildSectionedCard({
    title: '❓ 请确认以下选项',
    template: 'wathet',
    markdown: `请在 \`${timeoutSec}s\` 内先点选各题选项，然后点击底部「✅ 确认提交选择」：`,
    sections,
    footer: '每题至少选 1 项后即可提交给 Antigravity 继续执行',
  });
}
