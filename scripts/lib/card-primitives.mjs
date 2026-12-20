export const sanitizeForFeishuMarkdown = (text) => (!text ? '' : String(text).replace(/\0/g, '').replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '`$1`'));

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

function cardShell({ title, template = 'blue', elements, footer = '', summary = '' }) {
  if (footer) elements.push({ tag: 'markdown', content: `<font color='grey'>${String(footer).replace(/</g, '&lt;').replace(/>/g, '&gt;')}</font>`, text_size: 'notation' });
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
    if (s.title) elements.push({ tag: 'markdown', content: `<font color='grey'>**${s.title}**</font>`, text_size: 'notation' });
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
