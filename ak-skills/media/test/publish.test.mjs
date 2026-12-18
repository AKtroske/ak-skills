import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetsBranch, publishSteps, publish, replaceDemoBlock, redact } from '../lib/publish.mjs';
import { DEMO_START, DEMO_END } from '../lib/body.mjs';

const PR = 'https://github.com/acme/widgets/pull/7';
const HEAD = 'ak/gold-pr';

function mkdir(files = ['demo.mp4', 'demo.gif', 'walkthrough.html', 'architecture.html', 'report.md']) {
  const dir = mkdtempSync(join(tmpdir(), 'pub-'));
  for (const f of files) writeFileSync(join(dir, f), f === 'report.md' ? '# Report\n' : 'x');
  return dir;
}

// A fake run: records every call; `fail` is a predicate on the joined command line.
const UPLOAD = 'https://github.com/user-attachments/assets/3e14ed61-aeec-45d4-a053-c8591a1cb9cb';
// An upload URL in the run's own text, above the Demo section: it must never become the video.
const SPOOF = 'https://github.com/user-attachments/assets/00000000-0000-0000-0000-000000000bad';

// `upload`: the URL GitHub gives the report's attached demo.mp4 (null: none found), as gh returns it.
function fake({ fail = () => false, body = 'Intro\n\n✅ 1 passed · ❌ 0 failed · ⚠️ 0 not tested\n\n| a |\n', extList = 'github/gh-pr-artifact\tpr-artifact', upload = UPLOAD } = {}) {
  const calls = [];
  const run = (cmd, args, opts) => {
    const line = [cmd, ...args].join(' ');
    calls.push({ cmd, args, line, opts });
    if (fail(line)) return { code: 1, stdout: '', stderr: 'boom' };
    if (line.startsWith('gh extension list')) return { code: 0, stdout: extList, stderr: '' };
    if (line.startsWith('gh pr view')) return { code: 0, stdout: JSON.stringify({ headRefName: HEAD, body, url: PR }), stderr: '' };
    if (line.startsWith('git remote get-url')) return { code: 0, stdout: 'git@github.com:acme/widgets.git\n', stderr: '' };
    if (line.startsWith('gh pr-artifact list')) return { code: 0, stdout: JSON.stringify([{ name: 'walkthrough', number: 1 }, { name: 'report', number: 3 }]), stderr: '' };
    if (line.startsWith('gh pr-artifact view')) {
      const ok = args[3] === '3';
      const intro = `# Title\n\nIntent text mentions ${SPOOF}\n\n`;
      return { code: ok ? 0 : 1, stdout: ok ? `${intro}## Demo\n\n${upload ? `[Recording (58 s)](${upload})` : '[Recording (58 s)](./demo.mp4)'}\n` : '', stderr: ok ? '' : 'no artifact' };
    }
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
  assert.equal(push.args[2], 'https://github.com/acme/widgets.git');
  assert.ok(!calls.some((c) => c.line.startsWith('git remote')));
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

test('body edit shows the GIF from the assets branch and the uploaded video as a bare line', () => {
  const dir = mkdir();
  const f = fake();
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.deepEqual(r.warnings, []);
  const edit = f.calls.find((c) => c.line.startsWith('gh pr edit'));
  assert.ok(edit.args.includes('--body-file'));
  const text = readFileSync(edit.args[edit.args.indexOf('--body-file') + 1], 'utf8');
  assert.ok(text.includes('blob/ak/gold-pr-assets/demo.gif?raw=true'));
  assert.ok(text.split('\n').includes(UPLOAD), 'the upload sits on a line of its own, so GitHub plays it');
  assert.ok(!text.includes('demo.mp4?raw=true'));
  assert.ok(!text.includes(SPOOF));
  assert.equal(text.split(DEMO_START).length, 2);
  // The upload is read only after the report, which carries the attachment, is published.
  const i = (p) => f.calls.findIndex((c) => c.line.startsWith(p));
  assert.ok(f.calls.findIndex((c) => c.line.includes('report.md#report')) < i('gh pr-artifact list'));
  assert.ok(i('gh pr-artifact list') < i('gh pr-artifact view') && i('gh pr-artifact view') < i('gh pr edit'));
  // The default lists only the head commit's artifacts; a moved head would hide the report.
  const list = f.calls[i('gh pr-artifact list')].args;
  assert.equal(list[list.indexOf('--commit') + 1], 'all');
});

test('no upload found: the body links the assets-branch file and says why', () => {
  const dir = mkdir();
  const f = fake({ upload: null });
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.ok(r.warnings.some((w) => /no uploaded copy of demo\.mp4/.test(w)));
  assert.ok(!readFileSync(f.calls.find((c) => c.line.startsWith('gh pr edit')).args.at(-1), 'utf8').includes(SPOOF), 'a URL in the run text is not taken instead');
  const edit = f.calls.find((c) => c.line.startsWith('gh pr edit'));
  const text = readFileSync(edit.args[edit.args.indexOf('--body-file') + 1], 'utf8');
  assert.ok(text.includes('blob/ak/gold-pr-assets/demo.mp4?raw=true'));
});

test('a comment fallback never looks for an upload', () => {
  const dir = mkdir();
  const f = fake({ extList: 'other/ext' });
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(r.mode, 'comment');
  assert.ok(!f.calls.some((c) => c.line.startsWith('gh pr-artifact list')));
  assert.ok(!r.warnings.some((w) => /uploaded copy/.test(w)));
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
    return f.calls.filter((c) => c.line.startsWith('gh pr-artifact publish')).map((c) => c.args.find((a) => a.includes('#')).split('#')[1]);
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

test('failed pr view: no body edit, warning, artifacts still attempted', () => {
  for (const bad of [{ code: 1, stdout: '' }, { code: 0, stdout: 'not json' }, { code: 0, stdout: '{"headRefName":"x"}' }]) {
    const dir = mkdir();
    const f = fake();
    const run = (cmd, args, o) => (`${cmd} ${args.join(' ')}`.startsWith('gh pr view') ? { code: bad.code, stdout: bad.stdout, stderr: 'nope' } : f.run(cmd, args, o));
    const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run });
    assert.ok(!f.calls.some((c) => c.line.startsWith('gh pr edit')));
    assert.ok(r.warnings.some((w) => /body/.test(w) || /pr view/.test(w)));
    assert.equal(r.mode, 'html');
  }
});

test('unknown head branch warns why assets were skipped', () => {
  const dir = mkdir();
  const f = fake();
  const run = (cmd, args, o) => (`${cmd} ${args.join(' ')}`.startsWith('gh pr view') ? { code: 1, stdout: '', stderr: 'x' } : f.run(cmd, args, o));
  const r = publish({ prUrl: PR, dir, lead: 'html', run });
  assert.ok(r.warnings.some((w) => /head branch unknown/.test(w)));
  assert.ok(!f.calls.some((c) => c.line.includes(' push ')));
});

test('unparseable PR url warns', () => {
  const f = fake();
  const r = publish({ prUrl: 'nonsense', dir: mkdir(), headBranch: HEAD, lead: 'comment', run: f.run });
  assert.ok(r.warnings.some((w) => /owner\/repo/.test(w)));
});

test('redact strips credentials; warnings never carry them', () => {
  assert.equal(redact('fatal: https://user:tok@github.com/a/b.git denied'), 'fatal: https://***@github.com/a/b.git denied');
  const dir = mkdir();
  const f = fake();
  const run = (cmd, args, o) => (args.includes('push') ? { code: 1, stdout: '', stderr: 'bad https://u:SECRET@github.com/a/b.git' } : f.run(cmd, args, o));
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run });
  assert.ok(r.warnings.length && !r.warnings.join('\n').includes('SECRET'));
});

test('a throw while preparing assets becomes a warning; artifacts still publish', () => {
  const dir = mkdir();
  const f = fake();
  const real = join(dir, 'demo.mp4');
  // demo.mp4 as a directory makes copyFileSync throw.
  rmSync(real); mkdirSync(real);
  const r = publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(r.mode, 'html');
  assert.ok(r.warnings.some((w) => /^assets:/.test(w)));
});

test('commit disables gpg signing', () => {
  const f = fake();
  publish({ prUrl: PR, dir: mkdir(), headBranch: HEAD, lead: 'html', run: f.run });
  assert.ok(f.calls.find((c) => c.args.includes('commit')).args.includes('commit.gpgsign=false'));
});

test('replaceDemoBlock leaves blank lines elsewhere untouched', () => {
  const block = `${DEMO_START}\nnew\n${DEMO_END}`;
  const fence = '```\na\n\n\n\nb\n```';
  const body = `${fence}\n\n${DEMO_START}\nx\n${DEMO_END}\n\ntail\n`;
  const out = replaceDemoBlock(body, block);
  assert.ok(out.includes(fence));
});

test('narrated and seconds flow into the demo block', () => {
  const f = fake();
  publish({ prUrl: PR, dir: mkdir(), headBranch: HEAD, lead: 'html', run: f.run, narrated: true, seconds: 42 });
  const edit = f.calls.find((c) => c.line.startsWith('gh pr edit'));
  const text = readFileSync(edit.args[edit.args.indexOf('--body-file') + 1], 'utf8');
  assert.ok(text.includes('Narrated demo (42 s)'));
});

const validData = () => ({
  title: 'Saved searches', intent: 'People can save a search.',
  requirements: [{ id: 'R-1', text: 'Save it', source: 'spec' }], spec_link: null,
  verification: { recorded: true, counts: { passed: 1, failed: 0, not_tested: 0 },
    rows: [{ requirement: 'R-1', how: 'Ran it', result: 'pass', checks: [] }] },
  needs_human: [], implementation: null, architecture: null, demo: null,
});

test('pages learn about the demo: pr-data gets the asset URLs and pages are re-rendered before artifacts publish', () => {
  const dir = mkdir();
  writeFileSync(join(dir, 'pr-data.json'), JSON.stringify(validData()));
  const seen = {};
  const f = fake();
  const run = (cmd, args, o) => {
    if (`${cmd} ${args.join(' ')}`.startsWith('gh pr-artifact publish')) {
      seen.walkthrough ??= readFileSync(join(dir, 'walkthrough.html'), 'utf8');
    }
    return f.run(cmd, args, o);
  };
  publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run, seconds: 42, narrated: true });
  const mp4 = 'https://github.com/acme/widgets/blob/ak/gold-pr-assets/demo.mp4?raw=true';
  const data = JSON.parse(readFileSync(join(dir, 'pr-data.json'), 'utf8'));
  assert.deepEqual(data.demo, { mp4_url: mp4, gif_url: mp4.replace('demo.mp4', 'demo.gif'), seconds: 42, narrated: true });
  // GitHub's HTML preview does not play a <video>, so the walkthrough carries the GIF and a pointer.
  assert.ok(seen.walkthrough.includes('src="data:image/gif;base64,'));
  assert.ok(seen.walkthrough.includes('narrated recording (42 s) plays in the PR description'));
  assert.ok(!seen.walkthrough.includes('<video'));
  assert.ok(!seen.walkthrough.includes('No recording'));
  const report = readFileSync(join(dir, 'report.md'), 'utf8');
  assert.ok(report.includes('(./demo.mp4)'));
  assert.ok(!report.includes('No recording'));
});

test('a failed push leaves pr-data and the pages untouched', () => {
  const dir = mkdir();
  writeFileSync(join(dir, 'pr-data.json'), JSON.stringify(validData()));
  const f = fake({ fail: (l) => l.includes(' push ') });
  publish({ prUrl: PR, dir, headBranch: HEAD, lead: 'html', run: f.run });
  assert.equal(JSON.parse(readFileSync(join(dir, 'pr-data.json'), 'utf8')).demo, null);
  assert.equal(readFileSync(join(dir, 'walkthrough.html'), 'utf8'), 'x');
});
