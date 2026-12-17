// Everything gathered from runs, commits or sessions is untrusted. These are the only escapers the renderers use.
export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Markdown text: no raw HTML and no live syntax for links, images, code or emphasis.
// Newlines become <br>, or a space when oneLine is set (headings).
export function escMdText(s, oneLine = false) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\\[\]()`*_~]/g, '\\$&')
    .replace(/#(?=\d)/g, '&#35;')            // no issue / PR auto-links
    .replace(/@(?=\w)/g, '&#64;')            // no @mentions
    .replace(/^(#|[-+=])/gm, '\\$1')          // line-start block markers
    .replace(/^(\d+)\./gm, '$1\\.')
    .replace(/\r\n|\r|\n/g, oneLine ? ' ' : '<br>');
}

// A Markdown table cell: as escMdText, plus no pipes.
export function escCell(s) {
  return escMdText(s).replace(/\|/g, '\\|');
}

// Safe as a fragment id: [a-z0-9-] only.
export function slug(s) {
  return String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';
}

export const isHttpUrl = (u) => typeof u === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(u);

// Percent-encode the characters that would end a Markdown link target early.
export function encodeMdUrl(u) {
  return String(u).replace(/[()\[\]\s]/g, (c) => ({ '(': '%28', ')': '%29', '[': '%5B', ']': '%5D' })[c] || '%20');
}
