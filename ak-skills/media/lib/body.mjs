// Renders the fixed PR description from PrData. All text is untrusted and escaped.
import { escCell, escMdText, isHttpUrl, encodeMdUrl } from './esc.mjs';

export const DEMO_START = '<!-- gold-pr:demo -->';
export const DEMO_END = '<!-- /gold-pr:demo -->';

const MAX_REQS = 12;
const LABEL = { pass: '✅ pass', fail: '❌ fail', partial: '◐ partial', 'not tested': '⚠️ not tested' };

const short = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

function requirements(d) {
  let reqs = d.requirements;
  const lines = [];
  if (reqs.length > MAX_REQS && d.spec_link) {
    const link = isHttpUrl(d.spec_link) ? `<${encodeMdUrl(d.spec_link)}>` : escMdText(d.spec_link, true);
    lines.push(`Spec: ${link}`, '');
    reqs = reqs.map((r, i) => [r, i]).sort((a, b) => a[0].text.length - b[0].text.length || a[1] - b[1])
      .slice(0, MAX_REQS).sort((a, b) => a[1] - b[1]).map(([r]) => r);
  }
  return [...lines, ...reqs.map((r) => `- ${escMdText(r.id, true)} ${escMdText(r.text, true)}`)].join('\n');
}

// A video GitHub stores as an upload. Only these play inside a PR description, and only as a
// bare URL on a line of its own; a link to a file on a branch downloads instead of playing.
export const PLAYABLE_RE = /^https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+$/;

function demoBlock(demo) {
  const lines = [DEMO_START];
  if (isHttpUrl(demo.gif_url)) lines.push(`![Demo](${encodeMdUrl(demo.gif_url)})`, '');
  if (isHttpUrl(demo.mp4_url)) {
    const kind = demo.narrated ? 'Narrated demo' : 'Demo recording';
    const label = `${kind} (${Math.round(demo.seconds || 0)} s)`;
    if (PLAYABLE_RE.test(demo.mp4_url)) lines.push(`${label}:`, '', demo.mp4_url, '');
    else lines.push(`▶ [${label}](${encodeMdUrl(demo.mp4_url)})`, '');
  }
  lines.push('Interactive pages: Artifacts tab', DEMO_END);
  return lines.join('\n');
}

function verification(d) {
  const v = d.verification;
  const out = [];
  if (!v.recorded) out.push("Verification wasn't recorded for this change.");
  else out.push(`✅ ${v.counts.passed} passed · ❌ ${v.counts.failed} failed · ⚠️ ${v.counts.not_tested} not tested`, '',
    '| Requirement | How it was checked | Result |', '| --- | --- | --- |');
  if (v.recorded) for (const r of v.rows) {
    const req = d.requirements.find((x) => x.id === r.requirement);
    const name = req ? `${req.id} ${short(req.text)}` : r.requirement;
    out.push(`| ${escCell(name)} | ${escCell(r.how)} | ${LABEL[r.result] ?? escCell(r.result)} |`);
  }
  if (d.demo) out.push('', demoBlock(d.demo));
  return out.join('\n');
}

function implementation(d) {
  const i = d.implementation;
  if (!i) return '';
  const details = i.details.map((s) => `- ${escMdText(s, true)}`).join('\n');
  return `<details><summary>Implementation</summary>\n\n${escMdText(i.architecture)}\n\n${details ? `${details}\n\n` : ''}</details>`;
}

export function renderBody(d, template) {
  const sections = {
    intent: String(d.intent ?? '').trim() ? String(d.intent).trim().split(/\n\s*\n/).map((p) => escMdText(p.trim())).join('\n\n') : '',
    requirements: requirements(d),
    verification: verification(d),
    needs_human: d.needs_human.map((s) => `- ${escMdText(s, true)}`).join('\n'),
    implementation: implementation(d),
  };
  // One pass over the template only: inserted content is never rescanned.
  const out = template.replace(/(?:^|(?<=\n))(?:## [^\n]*\n\n)?\{\{(\w+)\}\}/g, (m, key) => {
    if (!(key in sections)) return m;
    const content = sections[key];
    if (!content) return '';
    return m.slice(0, m.length - key.length - 4) + content;
  });
  return out.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
