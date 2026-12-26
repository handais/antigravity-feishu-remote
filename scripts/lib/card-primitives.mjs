export const sanitizeForFeishuMarkdown = (text) => {
  if (!text) return '';
  let s = String(text);
  if (s.indexOf('\0') >= 0) s = s.replace(/\0/g, '');
  let idx = s.indexOf('](file://');
  if (idx >= 0) {
    const parts = [];
    let last = 0;
    while (idx >= 0) {
      const prevClose = idx >= 1 ? s.lastIndexOf(']', idx - 1) : -1;
      const searchFrom = Math.max(last, prevClose + 1);
      const openBr = s.indexOf('[', searchFrom);
      const closePar = s.indexOf(')', idx + 9);
      if (openBr >= searchFrom && openBr + 1 < idx && closePar > idx + 9) {
        parts.push(s.slice(last, openBr), '`', s.slice(openBr + 1, idx), '`');
        last = closePar + 1;
        idx = s.indexOf('](file://', last);
        continue;
      }
      idx = s.indexOf('](file://', idx + 9);
    }
    if (last > 0) { parts.push(s.slice(last)); return parts.join(''); }
  }
  return s;
};

export function chunkButtons(buttons, perRow = 3) {
  const step = Math.max(1, Math.min(5, Number(perRow) || 3)), rows = [];
  for (let i = 0; i < buttons.length; i += step) rows.push(buttons.slice(i, i + step));
  return rows;
}

export const buildButtonRowElement = (row) => ({
  tag: 'column_set', flex_mode: 'flow', horizontal_spacing: 'small',
  columns: row.slice(0, 5).map((b) => ({
    tag: 'column', width: 'auto',
    elements: [{ tag: 'button', text: { tag: 'plain_text', content: b.label }, type: b.type || 'default', size: 'small', behaviors: [{ type: 'callback', value: b.value || {} }] }],
  })),
});

function pushButtonRows(elements, rows) {
  for (const row of rows) {
    if (!Array.isArray(row) || !row.length) continue;
    for (const slice of row.length > 5 ? chunkButtons(row, 5) : [row]) elements.push(buildButtonRowElement(slice));
  }
}

const VALID_TAG_COLORS = new Set(['neutral', 'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange', 'red', 'carmine', 'violet', 'purple', 'indigo', 'lime']);
const escFooterText = (s) => String(s ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderFooterMarkdown(footer) {
  if (!footer) return '';
  if (typeof footer === 'string') return `<font color='grey'>${escFooterText(footer)}</font>`;
  if (typeof footer === 'object') {
    const tags = Array.isArray(footer.tags) ? footer.tags.filter((t) => t && String(t.text || '').trim()) : [];
    const tagLine = tags.map((t) => `<text_tag color='${VALID_TAG_COLORS.has(t.color) ? t.color : 'neutral'}'>${escFooterText(String(t.text).trim())}</text_tag>`).join(' ');
    const meta = String(footer.meta || '').trim();
    const metaLine = meta ? `<font color='grey'>${escFooterText(meta)}</font>` : '';
    return [tagLine, metaLine].filter(Boolean).join('\n');
  }
  return '';
}

function cardShell({ title, template = 'blue', elements, footer = '', summary = '' }) {
  const footerMd = renderFooterMarkdown(footer);
  if (footerMd) elements.push({ tag: 'markdown', content: footerMd, text_size: 'notation' });
  const sum = String(summary || '').trim();
  return { schema: '2.0', config: { wide_screen_mode: true, update_multi: true, ...(sum ? { summary: { content: sum } } : {}) }, header: { template, title: { tag: 'plain_text', content: title } }, body: { elements } };
}

export function buildCard({ title, template = 'blue', markdown = '', footer = '', buttonRows = [], summary = '' }) {
  const elements = [{ tag: 'markdown', content: markdown || ' ' }];
  pushButtonRows(elements, buttonRows);
  return cardShell({ title, template, elements, footer, summary });
}

export function buildSectionedCard({ title, template = 'blue', markdown = '', sections = [], footer = '', summary = '' }) {
  const elements = [{ tag: 'markdown', content: markdown || ' ' }];
  for (const s of sections) {
    const validRows = Array.isArray(s?.rows) ? s.rows.filter((r) => Array.isArray(r) && r.length > 0) : [];
    const hasMd = Boolean(s?.markdown && String(s.markdown).trim());
    if (!validRows.length && !hasMd) continue;
    if (s.divider !== false) elements.push({ tag: 'hr' });
    if (s.title) elements.push({ tag: 'markdown', content: `<font color='grey'>**${escFooterText(s.title)}**</font>`, text_size: 'notation' });
    if (hasMd) elements.push({ tag: 'markdown', content: s.markdown });
    pushButtonRows(elements, validRows);
  }
  return cardShell({ title, template, elements, footer, summary });
}

function stampEl(el, root) {
  if (!el || typeof el !== 'object') return el;
  if (el.tag === 'button' && Array.isArray(el.behaviors)) {
    return { ...el, behaviors: el.behaviors.map((b) => (b?.type === 'callback' && b.value && typeof b.value === 'object' && !Array.isArray(b.value) && !b.value.threadRootId ? { ...b, value: { ...b.value, threadRootId: root } } : b)) };
  }
  if (el.tag === 'column_set' && Array.isArray(el.columns)) {
    return { ...el, columns: el.columns.map((c) => (c && Array.isArray(c.elements) ? { ...c, elements: c.elements.map((x) => stampEl(x, root)) } : c)) };
  }
  return Array.isArray(el.elements) ? { ...el, elements: el.elements.map((x) => stampEl(x, root)) } : el;
}

export function stampCardThreadRoot(card, threadRootId) {
  const root = String(threadRootId || '').trim();
  if (!root || !Array.isArray(card?.body?.elements)) return card;
  return { ...card, body: { ...card.body, elements: card.body.elements.map((el) => stampEl(el, root)) } };
}
