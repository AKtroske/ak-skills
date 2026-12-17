// Everything gathered from runs, commits or sessions is untrusted. These are the only escapers the renderers use.
export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// A Markdown table cell: no raw HTML, no pipes, no line breaks.
export function escCell(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\').replace(/\|/g, '\\|')
    .replace(/\r\n|\r|\n/g, '<br>');
}

// Safe as a fragment id: [a-z0-9-] only.
export function slug(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
}

export const isHttpUrl = (u) => typeof u === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(u);
