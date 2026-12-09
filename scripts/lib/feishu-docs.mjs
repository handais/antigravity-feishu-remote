import { assertLarkOk, splitMarkdownChunks, unwrapLarkError } from './feishu-api.mjs';

const DOC_URL_RE = /https?:\/\/((?:[a-zA-Z0-9-]+\.)*(?:feishu\.cn|larksuite\.com))\/(docx|wiki)\/([a-zA-Z0-9_-]+)/gi;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function extractFeishuDocLinks(text) {
  const raw = String(text || '');
  if (!raw) return [];
  const seen = new Set(), out = [];
  for (const m of raw.matchAll(DOC_URL_RE)) {
    const host = m[1], kind = m[2].toLowerCase(), token = m[3], key = `${kind}:${token}`;
    if (!seen.has(key)) { seen.add(key); out.push({ kind, token, host, url: `https://${host}/${kind}/${token}` }); }
  }
  return out;
}

export function parseDocTarget(input, domain = 'feishu') {
  const trimmed = String(input || '').trim();
  if (!trimmed) throw new Error('Missing Feishu document URL or token.');
  const links = extractFeishuDocLinks(trimmed);
  if (links.length > 0) return links[0];
  const cleanToken = trimmed.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanToken) throw new Error(`Invalid Feishu document target: ${trimmed}`);
  const host = String(domain || '').toLowerCase() === 'lark' ? 'larksuite.com' : 'feishu.cn';
  return { kind: 'docx', token: cleanToken, host, url: `https://${host}/docx/${cleanToken}` };
}

async function resolveDocxIdFromTarget(client, parsed) {
  if (parsed.kind !== 'wiki') return parsed.token;
  let res;
  try { res = await client.wiki.v2.space.getNode({ params: { token: parsed.token } }); } catch (err) { throw unwrapLarkError(err, 'wiki.getNode'); }
  assertLarkOk(res, 'wiki.getNode');
  const node = res?.data?.node;
  if (!node?.obj_token) throw new Error('未找到对应的飞书知识库节点（可能链接无效或机器人无权访问）');
  if (node.obj_type !== 'docx') throw new Error(`该知识库节点类型为 \`${node.obj_type}\`，当前仅支持读取 \`docx\` 云文档`);
  return node.obj_token;
}

export function extractCommentReplyText(elements) {
  if (!Array.isArray(elements)) return '';
  return elements.map((el) => (el?.text_run?.text ? String(el.text_run.text) : el?.docs_link?.url ? String(el.docs_link.url) : el?.person?.user_id ? `@${el.person.user_id}` : '')).join('').trim();
}

export async function fetchFeishuDocComments(client, documentId) {
  const listFn = client?.drive?.v1?.fileComment?.list;
  if (typeof listFn !== 'function' || !documentId) return { comments: [], commentsWarning: '' };
  const comments = [], seenIds = new Set(), warnings = [];
  for (const isWhole of [false, true]) {
    try {
      const res = await listFn({ path: { file_token: documentId }, params: { file_type: 'docx', is_whole: isWhole, page_size: 100 } });
      assertLarkOk(res, 'drive.fileComment.list');
      for (const raw of Array.isArray(res?.data?.items) ? res.data.items : []) {
        const commentId = String(raw?.comment_id || '');
        if (commentId && seenIds.has(commentId)) continue;
        if (commentId) seenIds.add(commentId);
        const replies = (Array.isArray(raw?.reply_list?.replies) ? raw.reply_list.replies : [])
          .map((r) => ({ replyId: String(r?.reply_id || ''), text: extractCommentReplyText(r?.content?.elements), createTime: Number(r?.create_time || 0) }))
          .filter((r) => r.text);
        comments.push({ commentId, isWhole: Boolean(raw?.is_whole ?? isWhole), isSolved: Boolean(raw?.is_solved), quote: String(raw?.quote || '').trim(), replies, updateTime: Number(raw?.update_time || raw?.create_time || 0) });
      }
    } catch (err) { warnings.push(unwrapLarkError(err, 'drive.fileComment.list').message); }
  }
  comments.sort((a, b) => (a.updateTime || 0) - (b.updateTime || 0));
  return { comments, commentsWarning: comments.length === 0 && warnings.length > 0 ? warnings[0] : '' };
}

function formatCommentsSection(comments) {
  if (!Array.isArray(comments) || comments.length === 0) return '';
  return [
    '---', `【文档批注与评论（共 ${comments.length} 条）】`,
    ...comments.flatMap((c, i) => [
      `${i + 1}. [${c.isWhole ? '全文评论' : '划词批注'} · ${c.isSolved ? '已解决' : '未解决'}] ${c.quote ? `引用「${c.quote.replace(/\s+/g, ' ').slice(0, 120)}」` : ''}`.trim(),
      ...c.replies.map((r) => `   - ${r.text.replace(/\s+/g, ' ')}`),
    ]),
  ].join('\n');
}

export async function readFeishuDoc(client, target, { maxChars = 24000, domain = 'feishu', includeComments = true } = {}) {
  const parsed = parseDocTarget(target, domain), documentId = await resolveDocxIdFromTarget(client, parsed);
  const commentsP = includeComments ? fetchFeishuDocComments(client, documentId) : Promise.resolve({ comments: [], commentsWarning: '' });
  let metaRes, contentRes;
  try {
    [metaRes, contentRes] = await Promise.all([client.docx.v1.document.get({ path: { document_id: documentId } }), client.docx.v1.document.rawContent({ path: { document_id: documentId } })]);
  } catch (err) { throw unwrapLarkError(err, 'readFeishuDoc'); }
  assertLarkOk(metaRes, 'docx.get'); assertLarkOk(contentRes, 'docx.rawContent');
  const { comments, commentsWarning } = await commentsP;
  const docMeta = metaRes?.data?.document || {}, rawText = String(contentRes?.data?.content || '').trim();
  const commentsSection = formatCommentsSection(comments), combined = commentsSection ? `${rawText}\n\n${commentsSection}`.trim() : rawText;
  const totalChars = combined.length, limit = Math.max(200, Number(maxChars) || 24000), truncated = totalChars > limit;
  const content = !truncated ? combined
    : (commentsSection && commentsSection.length < Math.floor(limit * 0.45))
      ? `${rawText.slice(0, Math.max(100, limit - commentsSection.length - 48))}\n\n...(正文已截断，全文含批注共 ${totalChars} 字符)\n\n${commentsSection}`
      : `${combined.slice(0, limit)}\n\n...(已截断，全文共 ${totalChars} 字符)`;
  return { documentId, title: docMeta.title || '未命名文档', revisionId: docMeta.revision_id ?? null, content, truncated, totalChars, url: `https://${parsed.host}/docx/${documentId}`, comments, ...(commentsWarning ? { commentsWarning } : {}) };
}

export function sanitizeConvertedBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  return blocks.map((raw) => {
    const block = structuredClone(raw);
    if (block?.parent_id === '') delete block.parent_id;
    if (block?.block_type === 31 && block.table) { delete block.table.merge_info; if (block.table.property) delete block.table.property.merge_info; }
    return block;
  });
}

export function chunkDescendantBatches(firstLevelIds, blocks, maxBlocksPerBatch = 180) {
  if (!Array.isArray(firstLevelIds) || firstLevelIds.length === 0 || !Array.isArray(blocks) || blocks.length === 0) return [];
  const blockMap = new Map(blocks.filter((b) => b?.block_id).map((b) => [b.block_id, b]));
  const collectRootTree = (rootId) => {
    const collected = [], seen = new Set(), queue = [rootId];
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const node = blockMap.get(id);
      if (!node) continue;
      collected.push(node);
      if (Array.isArray(node.children)) queue.push(...node.children);
      if (Array.isArray(node.table?.cells)) queue.push(...node.table.cells);
    }
    return collected;
  };
  const batches = [];
  let curIds = [], curDesc = [], curSeen = new Set();
  for (const rootId of firstLevelIds) {
    const tree = collectRootTree(rootId);
    if (tree.length === 0) continue;
    if (curIds.length > 0 && curDesc.length + tree.length > maxBlocksPerBatch) {
      batches.push({ children_id: curIds, descendants: curDesc }); curIds = []; curDesc = []; curSeen = new Set();
    }
    curIds.push(rootId);
    for (const n of tree) if (!curSeen.has(n.block_id)) { curSeen.add(n.block_id); curDesc.push(n); }
  }
  if (curIds.length > 0 && curDesc.length > 0) batches.push({ children_id: curIds, descendants: curDesc });
  return batches;
}

export async function writeFeishuDoc(client, { title = '', markdown = '', documentId = '', grantOpenId = '', domain = 'feishu' } = {}) {
  const md = String(markdown || '').trim();
  if (!md) throw new Error('Document markdown content must not be empty.');
  const host = String(domain || '').toLowerCase() === 'lark' ? 'larksuite.com' : 'feishu.cn';
  let docId = '', resolvedTitle = String(title || '').trim() || 'Antigravity 文档', created = false;
  if (String(documentId || '').trim()) {
    docId = await resolveDocxIdFromTarget(client, parseDocTarget(documentId, domain));
    try { const m = await client.docx.v1.document.get({ path: { document_id: docId } }); if (m?.data?.document?.title) resolvedTitle = m.data.document.title; } catch {}
  } else {
    let createRes;
    try { createRes = await client.docx.v1.document.create({ data: { title: resolvedTitle } }); } catch (err) { throw unwrapLarkError(err, 'docx.create'); }
    assertLarkOk(createRes, 'docx.create');
    docId = createRes?.data?.document?.document_id || '';
    if (!docId) throw new Error('Feishu docx.create returned empty document_id');
    created = true;
  }
  const mdChunks = splitMarkdownChunks(md, 12000).filter((c) => c.trim());
  let blocksInserted = 0;
  for (let c = 0; c < mdChunks.length; c += 1) {
    let convertRes;
    try { convertRes = await client.docx.v1.document.convert({ data: { content_type: 'markdown', content: mdChunks[c] } }); } catch (err) { throw unwrapLarkError(err, 'docx.convert'); }
    assertLarkOk(convertRes, 'docx.convert');
    const batches = chunkDescendantBatches(convertRes?.data?.first_level_block_ids || [], sanitizeConvertedBlocks(convertRes?.data?.blocks || []), 180);
    for (let b = 0; b < batches.length; b += 1) {
      let ins;
      try { ins = await client.docx.v1.documentBlockDescendant.create({ path: { document_id: docId, block_id: docId }, data: { children_id: batches[b].children_id, index: -1, descendants: batches[b].descendants } }); }
      catch (err) { throw unwrapLarkError(err, 'docx.descendant.create'); }
      assertLarkOk(ins, 'docx.descendant.create');
      blocksInserted += batches[b].descendants.length;
      if (b < batches.length - 1 || c < mdChunks.length - 1) await sleep(380);
    }
  }
  let permissionGranted = !created, permissionWarning = '';
  if (created && grantOpenId && client?.drive?.v1?.permissionMember?.create) {
    try {
      assertLarkOk(await client.drive.v1.permissionMember.create({ path: { token: docId }, params: { type: 'docx', need_notification: false }, data: { member_type: 'openid', member_id: grantOpenId, perm: 'full_access', type: 'user' } }), 'drive.permissionMember.create');
      permissionGranted = true;
    } catch {
      permissionGranted = false;
      permissionWarning = '文档已由机器人创建，但未能自动授予你协作者权限（如需打开机器人新建文档，请在飞书开放平台开通 docs:permission.member:create 权限，或先在飞书建好文档把链接发我追加写入）';
    }
  }
  return { documentId: docId, title: resolvedTitle, url: `https://${host}/docx/${docId}`, created, blocksInserted, permissionGranted, permissionWarning };
}

export async function queryAppScopes(client) {
  let res;
  try { res = await client.request({ method: 'GET', url: '/open-apis/application/v6/scopes' }); } catch (err) { throw unwrapLarkError(err, 'queryAppScopes'); }
  assertLarkOk(res, 'queryAppScopes');
  const scopes = (Array.isArray(res?.data?.scopes) ? res.data.scopes : []).map((s) => ({ scopeName: String(s.scope_name || ''), scopeType: String(s.scope_type || 'tenant'), grantStatus: Number(s.grant_status ?? 0) }));
  return { scopes, granted: scopes.filter((s) => s.grantStatus === 1), pending: scopes.filter((s) => s.grantStatus !== 1) };
}

export async function applyPendingAppScopes(client) {
  try {
    const res = await client.request({ method: 'POST', url: '/open-apis/application/v6/scopes/apply', data: {} });
    return res && typeof res.code === 'number' && res.code !== 0 ? { ok: false, code: res.code, msg: res.msg || '申请失败' } : { ok: true, code: 0, msg: res?.msg || '已向管理员提交权限申请' };
  } catch (err) {
    const apiData = err?.response?.data;
    return apiData && typeof apiData === 'object' ? { ok: false, code: apiData.code ?? -1, msg: apiData.msg || apiData.error?.message || err.message || '申请失败' } : { ok: false, code: -1, msg: err?.message || String(err) };
  }
}
