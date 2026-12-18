// Publishes a demo onto a PR: media to an orphan assets branch, pages as PR artifacts with
// fallbacks, and a demo block in the PR body. Nothing here blocks a PR: artifact failures
// become warnings. Nothing pushes to main or to the PR's head branch.
import { existsSync, mkdtempSync, copyFileSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCmd } from './run.mjs';
import { DEMO_START, DEMO_END, PLAYABLE_RE, renderBody } from './body.mjs';
import { validatePrData } from './prdata.mjs';
import { writePages, reportMd } from './page.mjs';

export const DEFAULT_LEAD = 'html';
const MEDIA = ['demo.mp4', 'demo.gif'];

export function assetsBranch(headBranch) {
  return `ak/${String(headBranch).replace(/^ak\//, '').replace(/\//g, '-')}-assets`;
}

function parseRepo(prUrl) {
  const m = /^(https?):\/\/([^/@\s]+)\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(prUrl);
  return m ? { scheme: m[1], host: m[2], owner: m[3], repo: m[4] } : null;
}

// Never let a credential in a URL reach a warning.
export function redact(s) {
  return String(s ?? '').replace(/(https?:\/\/)[^@\s/]+@/g, '$1***@');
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
    const out = body.replace(re, () => (seen ? '' : ((seen = true), '\u0000BLOCK\u0000')));
    const [before, after] = out.split('\u0000BLOCK\u0000');
    return `${before.replace(/\n{3,}$/, '\n\n')}${block}${after.replace(/^\n{3,}/, '\n\n')}`;
  }
  const lines = body.split('\n');
  const i = lines.findIndex((l) => l.startsWith('✅ '));
  if (i < 0) return `${body.replace(/\s+$/, '')}\n\n${block}\n`;
  lines.splice(i + 1, 0, '', block);
  return lines.join('\n');
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function demoBlockFor({ mp4, gif, seconds, narrated }) {
  const d = {
    intent: '', requirements: [], needs_human: [], implementation: null,
    verification: { recorded: false },
    demo: { narrated: !!narrated, seconds, gif_url: gif, mp4_url: mp4 },
  };
  const out = renderBody(d, '{{verification}}');
  return out.slice(out.indexOf(DEMO_START), out.indexOf(DEMO_END) + DEMO_END.length);
}

// The upload URL GitHub gave demo.mp4 when the report artifact was published with --attach.
export function findPlayable({ prUrl, repo, run }) {
  const R = repo ? ['-R', `${repo.owner}/${repo.repo}`] : [];
  // --commit all: by default only the head commit's artifacts are listed, so a head that moved
  // since the report was published (or a merged PR) would list nothing.
  const list = run('gh', ['pr-artifact', 'list', prUrl, '--commit', 'all', '--json', 'number,name', ...R]);
  if (list.code !== 0) return null;
  let report;
  try { report = JSON.parse(list.stdout).find((a) => a && a.name === 'report'); } catch { return null; }
  if (!report || !Number.isInteger(report.number)) return null;
  const view = run('gh', ['pr-artifact', 'view', prUrl, String(report.number), '--json', 'body', '-q', '.body', ...R]);
  if (view.code !== 0) return null;
  // Only the Recording line reportMd writes under its last heading, "## Demo": the rest of the report
  // holds run text (intent, review items), which must never choose the video the description plays.
  const text = String(view.stdout);
  const at = text.lastIndexOf('\n## Demo\n');
  if (at < 0) return null;
  const m = /^\[Recording \(\d+ s\)\]\((https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+)\)$/m.exec(text.slice(at));
  return m && PLAYABLE_RE.test(m[1]) ? m[1] : null;
}

function pushAssets({ dir, branch, repo, run, warnings }) {
  const files = MEDIA.filter((f) => existsSync(join(dir, f)));
  if (!files.length) return [];
  // The push target comes from the PR URL, never from the checkout's origin.
  const url = `${repo.scheme}://${repo.host}/${repo.owner}/${repo.repo}.git`;
  let tmp;
  try {
    tmp = mkdtempSync(join(tmpdir(), 'open-pr-assets-'));
    for (const f of files) copyFileSync(join(dir, f), join(tmp, f));
    const g = (...a) => run('git', a, { cwd: tmp });
    const steps = [
      ['init', '-q'],
      ['add', ...files],
      ['-c', 'user.name=open-pr', '-c', 'user.email=open-pr@users.noreply.github.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Demo media'],
      ['push', '--force', url, `HEAD:refs/heads/${branch}`],
    ];
    for (const st of steps) {
      const r = g(...st);
      if (r.code !== 0) { warnings.push(`assets: git ${st.includes('push') ? 'push' : st.includes('commit') ? 'commit' : st[0]} failed: ${redact(r.stderr.trim())}`); return []; }
    }
    return files;
  } catch (e) {
    warnings.push(`assets: ${redact(e.message || e)}`);
    return [];
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
}

export function publish({ prUrl, dir, headBranch, lead = DEFAULT_LEAD, run = runCmd, narrated = false, seconds }) {
  const warnings = [];
  const repo = parseRepo(prUrl);
  const view = run('gh', ['pr', 'view', prUrl, '--json', 'headRefName,body,url']);
  let pr = {};
  try { pr = JSON.parse(view.stdout); } catch { /* falls back to the given values */ }
  if (view.code !== 0) warnings.push(`pr view failed: ${redact(view.stderr.trim())}`);
  else if (!pr || typeof pr !== 'object') warnings.push('pr view returned unparseable output');
  const bodyKnown = view.code === 0 && pr && typeof pr === 'object' && typeof pr.body === 'string';
  if (!pr || typeof pr !== 'object') pr = {};
  const head = headBranch || pr.headRefName;
  const branch = assetsBranch(head);

  // Media first: pages and the body may point at it.
  if (!repo) warnings.push('assets: could not parse owner/repo from the PR URL, media not uploaded');
  else if (!head) warnings.push('assets: head branch unknown (pr view failed and none given), media not uploaded');
  const pushed = repo && head ? pushAssets({ dir, branch, repo, run, warnings }) : [];
  const assets = pushed.map((f) => `https://github.com/${repo.owner}/${repo.repo}/blob/${branch}/${f}?raw=true`);

  const url = (f) => assets.find((a) => a.includes(`/${f}?`));
  let secs = Number.isFinite(seconds) ? seconds : 0;
  if (assets.length && !Number.isFinite(seconds) && existsSync(join(dir, 'demo.mp4'))) {
    const p = run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', join(dir, 'demo.mp4')]);
    const s = parseFloat(p.stdout);
    if (p.code === 0 && Number.isFinite(s)) secs = s;
  }

  // The pages are built from the same data as the body, so they learn about the demo now that its URLs are known.
  const dataFile = join(dir, 'pr-data.json');
  let pageData = null;
  if (url('demo.mp4') && existsSync(dataFile)) {
    try {
      pageData = JSON.parse(readFileSync(dataFile, 'utf8'));
      const v = validatePrData(pageData);
      if (!v.ok) throw new Error(v.errors.join('; '));
      pageData.demo = { mp4_url: url('demo.mp4'), gif_url: url('demo.gif') ?? null, seconds: secs, narrated: !!narrated };
      writeFileSync(dataFile, JSON.stringify(pageData, null, 2) + '\n');
      writePages(pageData, dir, { embed: 'gif', gifPath: join(dir, 'demo.gif'), attached: existsSync(join(dir, 'demo.mp4')) });
    } catch (e) {
      pageData = null;
      warnings.push(`pages: could not add the demo to the pages: ${redact(e.message || e)}`);
    }
  }

  // Pages, with fallbacks.
  let effective = lead;
  const ext = run('gh', ['extension', 'list']);
  if (effective !== 'comment' && !(ext.code === 0 && ext.stdout.includes('gh-pr-artifact'))) {
    warnings.push('gh pr-artifact is not installed: posting the report as a comment');
    effective = 'comment';
  }
  let reportOk = false;
  const attempt = (steps) => {
    const results = [];
    for (const s of steps) {
      const r = run(s.cmd, s.args);
      if (r.code !== 0) warnings.push(`${s.kind} failed: ${redact(r.stderr.trim()) || `exit ${r.code}`}`);
      results.push({ kind: s.kind, ok: r.code === 0 });
      if (s.kind === 'report' && r.code === 0) reportOk = true;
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
    // A comment cannot carry the attachment, so its report links the hosted recording.
    if (m === 'comment' && pageData) writeFileSync(join(dir, 'report.md'), reportMd(pageData, { attached: false }));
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

  // The report carried demo.mp4 as an attachment, so GitHub now stores it as an upload, the only
  // kind of video a PR description plays. Read its URL back for the body.
  let playable = null;
  if (reportOk && mode !== 'comment' && existsSync(join(dir, 'demo.mp4'))) {
    playable = findPlayable({ prUrl, repo, run });
    if (!playable) warnings.push('demo: no uploaded copy of demo.mp4 found on the report artifact; the description links the file, which downloads instead of playing');
  }

  // Demo block in the PR body.
  if (assets.length && !bodyKnown) {
    warnings.push('body: PR body unavailable, demo block not added');
  } else if (assets.length) {
    const block = demoBlockFor({ mp4: playable || url('demo.mp4'), gif: url('demo.gif'), seconds: secs, narrated });
    const tmp = mkdtempSync(join(tmpdir(), 'open-pr-body-'));
    try {
      const file = join(tmp, 'body.md');
      writeFileSync(file, replaceDemoBlock(pr.body, block));
      const r = run('gh', ['pr', 'edit', prUrl, '--body-file', file]);
      if (r.code !== 0) warnings.push(`body: gh pr edit failed: ${redact(r.stderr.trim())}`);
    } finally {
      // The tests read the file after publish returns, so only remove it when it is not a fake run.
      if (run === runCmd) rmSync(tmp, { recursive: true, force: true });
    }
  }
  return { mode, assets, warnings };
}
