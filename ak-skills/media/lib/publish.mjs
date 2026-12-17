// Publishes a demo onto a PR: media to an orphan assets branch, pages as PR artifacts with
// fallbacks, and a demo block in the PR body. Nothing here blocks a PR: artifact failures
// become warnings. Nothing pushes to main or to the PR's head branch.
import { existsSync, mkdtempSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCmd } from './run.mjs';
import { DEMO_START, DEMO_END, renderBody } from './body.mjs';

export const DEFAULT_LEAD = 'html';
const MEDIA = ['demo.mp4', 'demo.gif'];

export function assetsBranch(headBranch) {
  return `ak/${String(headBranch).replace(/^ak\//, '').replace(/\//g, '-')}-assets`;
}

function parseRepo(prUrl) {
  const m = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(prUrl);
  return m ? { owner: m[1], repo: m[2] } : null;
}

// The steps for one lead, in order. Pure apart from checking which files exist in dir.
export function publishSteps({ prUrl, dir, headBranch, lead = DEFAULT_LEAD }) {
  const has = (f) => existsSync(join(dir, f));
  const repo = parseRepo(prUrl);
  const R = repo ? ['-R', `${repo.owner}/${repo.repo}`] : [];
  const art = (kind, file, name, extra = []) => ({
    kind, cmd: 'gh', args: ['pr-artifact', 'publish', prUrl, `${join(dir, file)}#${name}`, ...extra, ...R],
  });
  const report = () => art('report', 'report.md', 'report', has('demo.mp4') ? ['--attach', join(dir, 'demo.mp4')] : []);
  const steps = [];
  if (lead === 'html') {
    if (has('walkthrough.html')) steps.push(art('walkthrough', 'walkthrough.html', 'walkthrough'));
    if (has('architecture.html')) steps.push(art('architecture', 'architecture.html', 'architecture'));
    if (has('report.md')) steps.push(report());
  } else if (lead === 'markdown') {
    if (has('report.md')) steps.push(report());
  } else if (has('report.md')) {
    steps.push({ kind: 'comment', cmd: 'gh', args: ['pr', 'comment', prUrl, '--body-file', join(dir, 'report.md')] });
  }
  return steps;
}

export function replaceDemoBlock(body, block) {
  const re = new RegExp(`${esc(DEMO_START)}[\\s\\S]*?${esc(DEMO_END)}`, 'g');
  const first = body.search(re);
  if (first >= 0) {
    let seen = false;
    return body.replace(re, () => (seen ? '' : ((seen = true), block))).replace(/\n{3,}/g, '\n\n');
  }
  const lines = body.split('\n');
  const i = lines.findIndex((l) => l.startsWith('✅ '));
  if (i < 0) return `${body.replace(/\s+$/, '')}\n\n${block}\n`;
  lines.splice(i + 1, 0, '', block);
  return lines.join('\n');
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function demoBlockFor({ mp4, gif, seconds }) {
  const d = {
    intent: '', requirements: [], needs_human: [], implementation: null,
    verification: { recorded: false },
    demo: { narrated: false, seconds, gif_url: gif, mp4_url: mp4 },
  };
  const out = renderBody(d, '{{verification}}');
  return out.slice(out.indexOf(DEMO_START), out.indexOf(DEMO_END) + DEMO_END.length);
}

function pushAssets({ dir, branch, run, warnings }) {
  const files = MEDIA.filter((f) => existsSync(join(dir, f)));
  if (!files.length) return [];
  const origin = run('git', ['remote', 'get-url', 'origin']);
  const url = origin.stdout.trim();
  if (origin.code !== 0 || !url) { warnings.push('assets: no origin remote, media not uploaded'); return []; }
  const tmp = mkdtempSync(join(tmpdir(), 'open-pr-assets-'));
  try {
    for (const f of files) copyFileSync(join(dir, f), join(tmp, f));
    const g = (...a) => run('git', a, { cwd: tmp });
    const ident = ['-c', 'user.name=open-pr', '-c', 'user.email=open-pr@users.noreply.github.com'];
    const steps = [
      ['init', '-q'],
      ['add', ...files],
      [...ident, 'commit', '-q', '-m', 'Demo media'],
      ['push', '--force', url, `HEAD:refs/heads/${branch}`],
    ];
    for (const s of steps) {
      const r = g(...s);
      if (r.code !== 0) { warnings.push(`assets: git ${s.find((x) => !x.startsWith('-') && x !== 'user.name=open-pr' && !x.startsWith('user.')) } failed: ${r.stderr.trim()}`); return []; }
    }
    return files;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function publish({ prUrl, dir, headBranch, lead = DEFAULT_LEAD, run = runCmd }) {
  const warnings = [];
  const repo = parseRepo(prUrl);
  const view = run('gh', ['pr', 'view', prUrl, '--json', 'headRefName,body,url']);
  let pr = {};
  try { pr = JSON.parse(view.stdout); } catch { /* falls back to the given values */ }
  if (view.code !== 0) warnings.push(`pr view failed: ${view.stderr.trim()}`);
  const head = headBranch || pr.headRefName;
  const branch = assetsBranch(head);

  // Media first: pages and the body may point at it.
  const pushed = repo && head ? pushAssets({ dir, branch, run, warnings }) : [];
  const assets = pushed.map((f) => `https://github.com/${repo.owner}/${repo.repo}/blob/${branch}/${f}?raw=true`);

  // Pages, with fallbacks.
  let effective = lead;
  const ext = run('gh', ['extension', 'list']);
  if (effective !== 'comment' && !(ext.code === 0 && ext.stdout.includes('gh-pr-artifact'))) {
    warnings.push('gh pr-artifact is not installed: posting the report as a comment');
    effective = 'comment';
  }
  const attempt = (steps) => {
    const results = [];
    for (const s of steps) {
      const r = run(s.cmd, s.args);
      if (r.code !== 0) warnings.push(`${s.kind} failed: ${r.stderr.trim() || `exit ${r.code}`}`);
      results.push({ kind: s.kind, ok: r.code === 0 });
    }
    return results;
  };
  const chain = [];
  if (effective === 'html') chain.push('html');
  if (effective !== 'comment') chain.push('markdown');
  chain.push('comment');
  let mode = 'comment';
  let published = false;
  for (const m of chain) {
    const steps = publishSteps({ prUrl, dir, headBranch: head, lead: m });
    if (!steps.length) { warnings.push(`${m}: nothing to publish`); continue; }
    if (m === 'html') {
      const [first, ...rest] = steps;
      if (first.kind !== 'walkthrough') { warnings.push('walkthrough: no walkthrough.html'); continue; }
      const [w] = attempt([first]);
      if (!w.ok) continue;
      attempt(rest);
      mode = 'html'; published = true; break;
    }
    const [r] = attempt(steps);
    if (r.ok) { mode = m; published = true; break; }
  }
  if (!published) mode = 'comment';

  // Demo block in the PR body.
  if (assets.length) {
    const url = (f) => assets.find((a) => a.includes(`/${f}?`));
    let seconds = 0;
    if (existsSync(join(dir, 'demo.mp4'))) {
      const p = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', join(dir, 'demo.mp4')]);
      const s = parseFloat(p.stdout);
      if (p.code === 0 && Number.isFinite(s)) seconds = s;
    }
    const block = demoBlockFor({ mp4: url('demo.mp4'), gif: url('demo.gif'), seconds });
    const tmp = mkdtempSync(join(tmpdir(), 'open-pr-body-'));
    try {
      const file = join(tmp, 'body.md');
      writeFileSync(file, replaceDemoBlock(pr.body ?? '', block));
      const r = run('gh', ['pr', 'edit', prUrl, '--body-file', file]);
      if (r.code !== 0) warnings.push(`body: gh pr edit failed: ${r.stderr.trim()}`);
    } finally {
      // The tests read the file after publish returns, so only remove it when it is not a fake run.
      if (run === runCmd) rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { mode, assets, warnings };
}
