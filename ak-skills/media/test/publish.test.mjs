import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetsBranch, publishSteps, publish, replaceDemoBlock } from '../lib/publish.mjs';
import { DEMO_START, DEMO_END } from '../lib/body.mjs';

const PR = 'https://github.com/acme/widgets/pull/7';
const HEAD = 'ak/gold-pr';

function mkdir(files = ['demo.mp4', 'demo.gif', 'walkthrough.html', 'architecture.html', 'report.md']) {
  const dir = mkdtempSync(join(tmpdir(), 'pub-'));
  for (const f of files) writeFileSync(join(dir, f), f === 'report.md' ? '# Report\n' : 'x');
  return dir;
}

// A fake run: records every call; `fail` is a predicate on the joined command line.
function fake({ fail = () => false, body = 'Intro\n\n✅ 1 passed · ❌ 0 failed · ⚠️ 0 not tested\n\n| a |\n', extList = 'github/gh-pr-artifact\tpr-artifact' } = {}) {
  const calls = [];
  const run = (cmd, args, opts) => {
    const line = [cmd, ...args].join(' ');
    calls.push({ cmd, args, line, opts });
    if (fail(line)) return { code: 1, stdout: '', stderr: 'boom' };
    if (line.startsWith('gh extension list')) return { code: 0, stdout: extList, stderr: '' };
    if (line.startsWith('gh pr view')) return { code: 0, stdout: JSON.stringify({ headRefName: HEAD, body, url: PR }), stderr: '' };
    if (line.startsWith('git remote get-url')) return { code: 0, stdout: 'git@github.com:acme/widgets.git\n', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

test('assetsBranch', () => {
  assert.equal(assetsBranch('ak/gold-pr'), 'ak/gold-pr-assets');
  assert.equal(assetsBranch('factory/20261217-x'), 'ak/factory-20261217-x-assets');
});

test('publishSteps is pure and ordered by lead', () => {
  const dir = mkdir();
  const html = publishSteps({ prUrl: PR, dir, headBranch: HEAD, lead: 'html' });
  assert.deepEqual(html.map((s) => s.kind), ['walkthrough', 'architecture', 'report']);
  assert.ok(html[0].args.includes('walkthrough.html#walkthrough'.replace('walkthrough.html', join(dir, 'walkthrough.html'))));
  assert.ok(!html[0].args.includes('--attach'));
  assert.ok(html[2].args.includes('--attach'));
  assert.deepEqual(publishSteps({ prUrl: PR, dir, headBranch: HEAD, lead: 'comment' }).map((s) => s.kind), ['comment']);
  const noVideo = mkdir(['report.md', 'walkthrough.html']);
  assert.ok(!publishSteps({ prUrl: PR, dir: noVideo, headBranch: HEAD, lead: 'markdown' })[0].args.includes('--attach'));
});

test('media goes through a temp git repo, only demo files, force push to the assets branch', () => {
  const dir = mkdir();
  const { run, calls } = fake();
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run });
  const push = calls.find((c) => c.line.includes(' push '));
  assert.ok(push.line.includes('--force'));
  assert.ok(push.line.includes('HEAD:refs/heads/ak/gold-pr-assets'));
  assert.ok(push.line.includes('git@github.com:acme/widgets.git'));
  assert.notEqual(push.opts.cwd, dir);
  assert.ok(calls.some((c) => c.line.startsWith('git init')));
  const add = calls.find((c) => c.cmd === 'git' && c.args.includes('add'));
  assert.deepEqual(add.args.slice(add.args.indexOf('add') + 1).sort(), ['demo.gif', 'demo.mp4']);
  assert.deepEqual(r.assets, [
    'https://github.com/acme/widgets/blob/ak/gold-pr-assets/demo.mp4?raw=true',
    'https://github.com/acme/widgets/blob/ak/gold-pr-assets/demo.gif?raw=true',
  ]);
});

test('html lead publishes pages, then the report copy with the video', () => {
  const dir = mkdir();
  const { run, calls } = fake();
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run });
  assert.equal(r.mode, 'html');
  assert.deepEqual(r.warnings, []);
  const art = calls.filter((c) => c.line.startsWith('gh pr-artifact publish'));
  assert.equal(art.length, 3);
  assert.ok(art.every((c) => c.args.includes('-R') && c.args.includes('acme/widgets')));
  assert.ok(art[0].line.includes('#walkthrough') && art[1].line.includes('#architecture') && art[2].line.includes('#report'));
  assert.ok(art[2].args.includes('--attach'));
});

test('walkthrough failure falls back to markdown, then to a comment', () => {
  const dir = mkdir();
  let f = fake({ fail: (l) => l.includes('walkthrough.html#') });
  let r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(r.mode, 'markdown');
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /walkthrough/);
  assert.ok(f.calls.some((c) => c.line.includes('report.md#report') && c.line.includes('--attach')));

  f = fake({ fail: (l) => l.includes('walkthrough.html#') || l.includes('report.md#report') });
  r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(r.mode, 'comment');
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[1], /report/);
  const c = f.calls.find((x) => x.line.startsWith('gh pr comment'));
  assert.ok(c.args.includes('--body-file') && c.args.includes(join(dir, 'report.md')));
});

test('missing pr-artifact extension warns and goes to the comment', () => {
  const dir = mkdir();
  const f = fake({ extList: 'other/ext' });
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(r.mode, 'comment');
  assert.ok(r.warnings.some((w) => /pr-artifact/.test(w)));
  assert.ok(!f.calls.some((c) => c.line.startsWith('gh pr-artifact publish')));
});

test('architecture and extra report failures only warn', () => {
  const dir = mkdir();
  const f = fake({ fail: (l) => l.includes('architecture.html#') || l.includes('report.md#report') });
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(r.mode, 'html');
  assert.equal(r.warnings.length, 2);
});

test('a failed assets push warns and skips the body edit; publish does not throw', () => {
  const dir = mkdir();
  const f = fake({ fail: (l) => l.includes(' push ') });
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(r.mode, 'html');
  assert.deepEqual(r.assets, []);
  assert.ok(r.warnings.some((w) => /assets/.test(w)));
  assert.ok(!f.calls.some((c) => c.line.startsWith('gh pr edit')));
});

test('body edit writes the demo block with assets-branch URLs', () => {
  const dir = mkdir();
  const f = fake();
  publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  const edit = f.calls.find((c) => c.line.startsWith('gh pr edit'));
  assert.ok(edit.args.includes('--body-file'));
  const text = readFileSync(edit.args[edit.args.indexOf('--body-file') + 1], 'utf8');
  assert.ok(text.includes('blob/ak/gold-pr-assets/demo.gif?raw=true'));
  assert.ok(text.includes('blob/ak/gold-pr-assets/demo.mp4?raw=true'));
  assert.equal(text.split(DEMO_START).length, 2);
});

test('no media: no push and no body edit', () => {
  const dir = mkdir(['report.md', 'walkthrough.html']);
  const f = fake();
  publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.ok(!f.calls.some((c) => c.line.includes(' push ') || c.line.startsWith('gh pr edit')));
});

test('republish issues the same artifact names and never pushes main or the head branch', () => {
  const dir = mkdir();
  const names = () => {
    const f = fake();
    publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
    for (const c of f.calls) {
      if (c.line.includes(' push ')) {
        assert.ok(!/refs\/heads\/main\b/.test(c.line));
        assert.ok(!c.line.includes(`refs/heads/${HEAD}`) || c.line.includes(`refs/heads/${HEAD}-assets`));
        assert.ok(!/ main\b/.test(c.line));
      }
    }
    return f.calls.filter((c) => c.line.startsWith('gh pr-artifact')).map((c) => c.args.find((a) => a.includes('#')).split('#')[1]);
  };
  assert.deepEqual(names(), names());
  assert.deepEqual(names(), ['walkthrough', 'architecture', 'report']);
});

test('replaceDemoBlock replaces an existing block once', () => {
  const block = `${DEMO_START}\nnew\n${DEMO_END}`;
  const body = `a\n\n${DEMO_START}\nSTALE\n${DEMO_END}\n\nb\n`;
  const out = replaceDemoBlock(body, block);
  assert.equal(out.split(DEMO_START).length, 2);
  assert.equal(out.split(DEMO_END).length, 2);
  assert.ok(out.includes('new') && !out.includes("STALE"));
  assert.ok(out.startsWith('a\n\n') && out.includes('\n\nb'));
  assert.equal(replaceDemoBlock(out, block), out);
});

test('replaceDemoBlock inserts after the counts line, or appends', () => {
  const block = `${DEMO_START}\nnew\n${DEMO_END}`;
  const out = replaceDemoBlock('Intro\n\n✅ 1 passed · ❌ 0 failed · ⚠️ 0 not tested\n\n| a |\n', block);
  assert.ok(out.indexOf('✅ 1 passed') < out.indexOf(DEMO_START));
  assert.ok(out.indexOf(DEMO_START) < out.indexOf('| a |'));
  const app = replaceDemoBlock('Just text\n', block);
  assert.ok(app.startsWith('Just text') && app.trimEnd().endsWith(DEMO_END));
});
