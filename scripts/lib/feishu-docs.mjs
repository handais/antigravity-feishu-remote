import { assertLarkOk, splitMarkdownChunks, unwrapLarkError } from './feishu-api.mjs';
import { safeSliceUtf16 } from './io-utils.mjs';

const DOC_URL_RE = /https?:\/\/((?:[a-zA-Z0-9-]+\.)*(?:feishu\.cn|larksuite\.com))\/(docx|wiki)\/([a-zA-Z0-9_-]+)/gi;
const FEISHU_DOC_HOST_RE = /(?:^|\.)(?:feishu\.cn|larksuite\.com)$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostFor = (d) => (String(d || '').toLowerCase() === 'lark' ? 'larksuite.com' : 'feishu.cn');
async function larkCall(op, fn) { let res; try { res = await fn(); } catch (err) { throw unwrapLarkError(err, op); } assertLarkOk(res, op); return res; }

export function extractFeishuDocLinks(text) {
  const raw = String(text || ''); if (!raw) return [];
  const seen = new Set(), out = [];
  for (const m of raw.matchAll(DOC_URL_RE)) {
    const host = m[1], kind = m[2].toLowerCase(), token = m[3], key = `${kind}:${token}`;
    if (!seen.has(key)) { seen.add(key); out.push({ kind, token, host, url: `https://${host}/${kind}/${token}` }); }
  }
  return out;
}

export function parseDocTarget(input, domain = 'feishu') {
  const t = String(input || '').trim(); if (!t) throw new Error('Missing Feishu document URL or token.');
  if (/^https?:\/\//i.test(t)) {
    let u;
    try { u = new URL(t); } catch { throw new Error(`Invalid Feishu document target: ${t}`); }
    if (!FEISHU_DOC_HOST_RE.test(u.hostname)) throw new Error(`Invalid Feishu document target: ${t}`);
    const m = u.pathname.match(/^\/(docx|wiki)\/([a-zA-Z0-9_-]+)/i);
    if (!m) throw new Error(`Invalid Feishu document target: ${t}`);
    const kind = m[1].toLowerCase(), token = m[2], host = u.hostname;
    return { kind, token, host, url: `https://${host}/${kind}/${token}` };
  }
  const links = extractFeishuDocLinks(t); if (links.length) return links[0];
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(t) || t.includes('://') || !/^[a-zA-Z0-9_-]+$/.test(t)) {
    throw new Error(`Invalid Feishu document target: ${t}`);
  }
  const host = hostFor(domain); return { kind: 'docx', token: t, host, url: `https://${host}/docx/${t}` };
}

async function resolveDocxIdFromTarget(client, parsed) {
  if (parsed.kind !== 'wiki') return parsed.token;
  const node = (await larkCall('wiki.getNode', () => client.wiki.v2.space.getNode({ params: { token: parsed.token } })))?.data?.node;
  if (!node?.obj_token) throw new Error('未找到对应的飞书知识库节点（可能链接无效或机器人无权访问）');
  if (node.obj_type !== 'docx') throw new Error(`该知识库节点类型为 \`${node.obj_type}\`，当前仅支持读取 \`docx\` 云文档`);
  return node.obj_token;
}

export const extractCommentReplyText = (els) => !Array.isArray(els) ? ''
  : els.map((e) => (e?.text_run?.text ? String(e.text_run.text) : e?.docs_link?.url ? String(e.docs_link.url) : e?.person?.user_id ? `@${e.person.user_id}` : '')).join('').trim();

export async function fetchFeishuDocComments(client, documentId) {
  const listFn = client?.drive?.v1?.fileComment?.list;
  if (typeof listFn !== 'function' || !documentId) return { comments: [], commentsWarning: '' };
  const comments = [], seen = new Set(), warnings = [];
  for (const isWhole of [false, true]) {
    try {
      const res = await larkCall('drive.fileComment.list', () => listFn({ path: { file_token: documentId }, params: { file_type: 'docx', is_whole: isWhole, page_size: 100 } }));
      for (const raw of Array.isArray(res?.data?.items) ? res.data.items : []) {
        const cid = String(raw?.comment_id || ''); if (cid && seen.has(cid)) continue; if (cid) seen.add(cid);
        const replies = (Array.isArray(raw?.reply_list?.replies) ? raw.reply_list.replies : []).map((r) => ({ replyId: String(r?.reply_id || ''), text: extractCommentReplyText(r?.content?.elements), createTime: Number(r?.create_time || 0) })).filter((r) => r.text);
        comments.push({ commentId: cid, isWhole: Boolean(raw?.is_whole ?? isWhole), isSolved: Boolean(raw?.is_solved), quote: String(raw?.quote || '').trim(), replies, updateTime: Number(raw?.update_time || raw?.create_time || 0) });
      }
    } catch (err) { warnings.push(unwrapLarkError(err, 'drive.fileComment.list').message); }
  }
  comments.sort((a, b) => (a.updateTime || 0) - (b.updateTime || 0));
  return { comments, commentsWarning: !comments.length && warnings.length ? warnings[0] : '' };
}

const formatCommentsSection = (comments) => !comments?.length ? '' : ['---', `【文档批注与评论（共 ${comments.length} 条）】`, ...comments.flatMap((c, i) => [`${i + 1}. [${c.isWhole ? '全文评论' : '划词批注'} · ${c.isSolved ? '已解决' : '未解决'}] ${c.quote ? `引用「${safeSliceUtf16(c.quote.replace(/\s+/g, ' '), 0, 120)}」` : ''}`.trim(), ...c.replies.map((r) => `   - ${r.text.replace(/\s+/g, ' ')}`)])].join('\n');

export async function readFeishuDoc(client, target, { maxChars = 24000, domain = 'feishu', includeComments = true } = {}) {
  const parsed = parseDocTarget(target, domain), documentId = await resolveDocxIdFromTarget(client, parsed);
  const commentsP = includeComments ? fetchFeishuDocComments(client, documentId) : Promise.resolve({ comments: [], commentsWarning: '' });
  let metaRes, contentRes;
  try { [metaRes, contentRes] = await Promise.all([client.docx.v1.document.get({ path: { document_id: documentId } }), client.docx.v1.document.rawContent({ path: { document_id: documentId } })]); } catch (err) { throw unwrapLarkError(err, 'readFeishuDoc'); }
  assertLarkOk(metaRes, 'docx.get'); assertLarkOk(contentRes, 'docx.rawContent');
  const { comments, commentsWarning } = await commentsP, meta = metaRes?.data?.document || {}, rawText = String(contentRes?.data?.content || '').trim();
  const cSec = formatCommentsSection(comments), combined = cSec ? `${rawText}\n\n${cSec}`.trim() : rawText, totalChars = combined.length, limit = Math.max(200, Number(maxChars) || 24000), truncated = totalChars > limit;
  const content = !truncated ? combined : (cSec && cSec.length < Math.floor(limit * 0.45)) ? `${rawText.slice(0, Math.max(100, limit - cSec.length - 48))}\n\n...(正文已截断，全文含批注共 ${totalChars} 字符)\n\n${cSec}` : `${combined.slice(0, limit)}\n\n...(已截断，全文共 ${totalChars} 字符)`;
  return { documentId, title: meta.title || '未命名文档', revisionId: meta.revision_id ?? null, content, truncated, totalChars, url: `https://${parsed.host}/docx/${documentId}`, comments, ...(commentsWarning ? { commentsWarning } : {}) };
}

export const sanitizeConvertedBlocks = (blocks) => !Array.isArray(blocks) ? [] : blocks.map((raw) => {
  const b = structuredClone(raw); if (b?.parent_id === '') delete b.parent_id;
  if (b?.block_type === 31 && b.table) { delete b.table.merge_info; if (b.table.property) delete b.table.property.merge_info; }
  return b;
});

export function chunkDescendantBatches(firstLevelIds, blocks, maxBlocks = 180) {
  if (!firstLevelIds?.length || !blocks?.length) return [];
  const map = new Map(blocks.filter((b) => b?.block_id).map((b) => [b.block_id, b])), batches = [];
  let curIds = [], curDesc = [], curSeen = new Set();
  for (const rootId of firstLevelIds) {
    const tree = [], seen = new Set(), q = [rootId];
    for (let qi = 0; qi < q.length; qi += 1) {
      const id = q[qi]; if (!id || seen.has(id)) continue; seen.add(id);
      const n = map.get(id); if (!n) continue; tree.push(n);
      if (Array.isArray(n.children)) q.push(...n.children); if (Array.isArray(n.table?.cells)) q.push(...n.table.cells);
    }
    if (!tree.length) continue;
    if (curIds.length && curDesc.length + tree.length > maxBlocks) { batches.push({ children_id: curIds, descendants: curDesc }); curIds = []; curDesc = []; curSeen = new Set(); }
    curIds.push(rootId); for (const n of tree) if (!curSeen.has(n.block_id)) { curSeen.add(n.block_id); curDesc.push(n); }
  }
  if (curIds.length && curDesc.length) batches.push({ children_id: curIds, descendants: curDesc });
  return batches;
}

export async function writeFeishuDoc(client, { title = '', markdown = '', documentId = '', grantOpenId = '', domain = 'feishu' } = {}) {
  const md = String(markdown || '').trim(); if (!md) throw new Error('Document markdown content must not be empty.');
  let docId = '', resolvedTitle = String(title || '').trim() || 'Antigravity 文档', created = false;
  if (String(documentId || '').trim()) {
    docId = await resolveDocxIdFromTarget(client, parseDocTarget(documentId, domain));
    try { const m = await client.docx.v1.document.get({ path: { document_id: docId } }); if (m?.data?.document?.title) resolvedTitle = m.data.document.title; } catch {}
  } else {
    const res = await larkCall('docx.create', () => client.docx.v1.document.create({ data: { title: resolvedTitle } }));
    docId = res?.data?.document?.document_id || ''; if (!docId) throw new Error('Feishu docx.create returned empty document_id');
    created = true;
  }
  const mdChunks = splitMarkdownChunks(md, 12000).filter((c) => c.trim()); let blocksInserted = 0;
  for (let c = 0; c < mdChunks.length; c += 1) {
    const conv = await larkCall('docx.convert', () => client.docx.v1.document.convert({ data: { content_type: 'markdown', content: mdChunks[c] } }));
    const batches = chunkDescendantBatches(conv?.data?.first_level_block_ids || [], sanitizeConvertedBlocks(conv?.data?.blocks || []), 180);
    for (let b = 0; b < batches.length; b += 1) {
      await larkCall('docx.descendant.create', () => client.docx.v1.documentBlockDescendant.create({ path: { document_id: docId, block_id: docId }, data: { children_id: batches[b].children_id, index: -1, descendants: batches[b].descendants } }));
      blocksInserted += batches[b].descendants.length;
      if (b < batches.length - 1 || c < mdChunks.length - 1) await sleep(380);
    }
  }
  let permissionGranted = !created, permissionWarning = '';
  if (created && grantOpenId && client?.drive?.v1?.permissionMember?.create) {
    try { await larkCall('drive.permissionMember.create', () => client.drive.v1.permissionMember.create({ path: { token: docId }, params: { type: 'docx', need_notification: false }, data: { member_type: 'openid', member_id: grantOpenId, perm: 'full_access', type: 'user' } })); permissionGranted = true; }
    catch { permissionGranted = false; permissionWarning = '文档已由机器人创建，但未能自动授予你协作者权限（如需打开机器人新建文档，请在飞书开放平台开通 docs:permission.member:create 权限，或先在飞书建好文档把链接发我追加写入）'; }
  }
  return { documentId: docId, title: resolvedTitle, url: `https://${hostFor(domain)}/docx/${docId}`, created, blocksInserted, permissionGranted, permissionWarning };
}

export async function queryAppScopes(client) {
  const res = await larkCall('queryAppScopes', () => client.request({ method: 'GET', url: '/open-apis/application/v6/scopes' }));
  const scopes = (Array.isArray(res?.data?.scopes) ? res.data.scopes : []).map((s) => ({ scopeName: String(s.scope_name || ''), scopeType: String(s.scope_type || 'tenant'), grantStatus: Number(s.grant_status ?? 0) }));
  return { scopes, granted: scopes.filter((s) => s.grantStatus === 1), pending: scopes.filter((s) => s.grantStatus !== 1) };
}

export async function applyPendingAppScopes(client) {
  try {
    const res = await client.request({ method: 'POST', url: '/open-apis/application/v6/scopes/apply', data: {} });
    return res && typeof res.code === 'number' && res.code !== 0 ? { ok: false, code: res.code, msg: res.msg || '申请失败' } : { ok: true, code: 0, msg: res?.msg || '已向管理员提交权限申请' };
  } catch (err) {
    const d = err?.response?.data; return d && typeof d === 'object' ? { ok: false, code: d.code ?? -1, msg: d.msg || d.error?.message || err.message || '申请失败' } : { ok: false, code: -1, msg: err?.message || String(err) };
  }
}
