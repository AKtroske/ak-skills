import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasFfmpeg, runCmd } from '../lib/run.mjs';
import { repoVisibility, pickEngine, wordErrorRate, voiceover, ensureVenv } from '../lib/voice.mjs';

const fakeRun = (map) => (cmd, args) => {
  const key = [cmd, ...args].join(' ');
  for (const [prefix, res] of Object.entries(map)) if (key.startsWith(prefix)) return { code: 0, stdout: '', stderr: '', ...res };
  return { code: 1, stdout: '', stderr: 'unexpected' };
};

test('repoVisibility reads gh output', () => {
  const git = { 'git rev-parse': { stdout: 'true\n' } };
  assert.equal(repoVisibility('/x', fakeRun({ ...git, gh: { stdout: 'PRIVATE\n' } })), 'private');
  assert.equal(repoVisibility('/x', fakeRun({ ...git, gh: { stdout: 'PUBLIC\n' } })), 'public');
});

test('repoVisibility: no repo is none, gh failure is unknown', () => {
  assert.equal(repoVisibility('/x', fakeRun({ 'git rev-parse': { code: 128 } })), 'none');
  assert.equal(repoVisibility('/x', fakeRun({ 'git rev-parse': { stdout: 'true\n' }, gh: { code: 1 } })), 'unknown');
});

test('pickEngine never clones for public or unknown', () => {
  assert.equal(pickEngine({ visibility: 'public', requested: 'qwen-small' }), 'say');
  assert.equal(pickEngine({ visibility: 'unknown' }), 'say');
  assert.equal(pickEngine({ visibility: 'unknown', requested: 'qwen-large' }), 'say');
  assert.equal(pickEngine({ visibility: 'private' }), 'qwen-small');
  assert.equal(pickEngine({ visibility: 'none', requested: 'qwen-large' }), 'qwen-large');
  assert.equal(pickEngine({ visibility: 'private', requested: 'say' }), 'say');
});

test('wordErrorRate', () => {
  assert.equal(wordErrorRate('To ask for Marisol', 'Task for Marisol'), 0.5);
  assert.equal(wordErrorRate('same words here', 'same words here'), 0);
  assert.equal(wordErrorRate('Hello, World!', 'hello world'), 0);
});

function setup() {
  const d = mkdtempSync(join(tmpdir(), 'media-voice-'));
  const script = join(d, 'script.txt');
  writeFileSync(script, '01|Buyers can find local agents.\n02|Jordan picks the starter offers.\n');
  return { d, script, out: join(d, 'out') };
}
const withFake = (mode, fn) => {
  const prev = process.env.AK_MEDIA_FAKE_TTS;
  process.env.AK_MEDIA_FAKE_TTS = mode;
  try { return fn(); } finally { if (prev === undefined) delete process.env.AK_MEDIA_FAKE_TTS; else process.env.AK_MEDIA_FAKE_TTS = prev; }
};
// Answers git/gh from a chosen visibility; everything else really runs.
const vis = (v, inner = runCmd) => (cmd, args, o) => {
  if (cmd === 'git') return v === 'none' ? { code: 128, stdout: '', stderr: '' } : { code: 0, stdout: 'true\n', stderr: '' };
  if (cmd === 'gh') return { code: 0, stdout: `${v.toUpperCase()}\n`, stderr: '' };
  return inner(cmd, args, o);
};
const haveSay = () => runCmd('say', ['-v', '?']).code === 0;

test('fake ok: clone engine, wer 0, lengths.json written', (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg missing');
  const { script, out, d } = setup();
  const r = withFake('ok', () => voiceover({ scriptPath: script, outDir: out, cwd: d, requested: 'qwen-small', run: vis('none') }));
  assert.deepEqual(r.lines.map((l) => [l.id, l.engine, l.wer]), [['01', 'qwen-small', 0], ['02', 'qwen-small', 0]]);
  assert.ok(r.lines.every((l) => l.seconds > 0));
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'lengths.json'), 'utf8')).lines, r.lines);
});

test('fake fail: every line falls back to say', (t) => {
  if (!hasFfmpeg() || !haveSay()) return t.skip('ffmpeg or say missing');
  const { script, out, d } = setup();
  const r = withFake('fail', () => voiceover({ scriptPath: script, outDir: out, cwd: d, run: vis('none') }));
  assert.deepEqual(r.lines.map((l) => l.engine), ['say', 'say']);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'lengths.json'), 'utf8')).lines, r.lines);
});

test('fake garble: line redone once, then say', (t) => {
  if (!hasFfmpeg() || !haveSay()) return t.skip('ffmpeg or say missing');
  const { script, out, d } = setup();
  let synths = 0;
  const run0 = (cmd, args, o) => {
    if (cmd === 'ffmpeg' && args.some((a) => String(a).startsWith('sine=')) && args.at(-1).endsWith('01.wav')) synths++;
    return runCmd(cmd, args, o);
  };
  const r = withFake('garble', () => voiceover({ scriptPath: script, outDir: out, cwd: d, run: vis('none', run0) }));
  assert.equal(r.lines[0].engine, 'say');
  assert.equal(synths, 2);
});

test('public repo never uses the clone even when asked', (t) => {
  if (!hasFfmpeg() || !haveSay()) return t.skip('ffmpeg or say missing');
  const { script, out, d } = setup();
  const r = withFake('ok', () => voiceover({ scriptPath: script, outDir: out, cwd: d, requested: 'qwen-large', run: vis('public') }));
  assert.deepEqual(r.lines.map((l) => l.engine), ['say', 'say']);
});

test('venv setup failure falls back to say for every line', (t) => {
  if (!hasFfmpeg() || !haveSay()) return t.skip('ffmpeg or say missing');
  const { script, out, d } = setup();
  const home = mkdtempSync(join(tmpdir(), 'media-home-'));
  mkdirSync(join(home, '.config', 'ak-demo', 'voice'), { recursive: true });
  writeFileSync(join(home, '.config', 'ak-demo', 'voice', 'ref20.wav'), 'x');
  writeFileSync(join(home, '.config', 'ak-demo', 'voice', 'ref20.txt'), 'x');
  const run = (cmd, args, o) => (/python/.test(cmd) ? { code: 1, stdout: '', stderr: 'no python' } : vis('none')(cmd, args, o));
  const prev = process.env.HOME; process.env.HOME = home;
  let r;
  try { r = voiceover({ scriptPath: script, outDir: out, cwd: d, run }); } finally { process.env.HOME = prev; }
  assert.deepEqual(r.lines.map((l) => l.engine), ['say', 'say']);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'lengths.json'), 'utf8')).lines, r.lines);
});

test('a clone WAV that will not convert falls back to say for that line', (t) => {
  if (!hasFfmpeg() || !haveSay()) return t.skip('ffmpeg or say missing');
  const { script, out, d } = setup();
  const base = vis('none');
  const run = (cmd, args, o) => (cmd === 'ffmpeg' && args.includes('loudnorm=I=-16:TP=-1.5') && args.some((a) => String(a).endsWith('raw/01.wav'))
    ? { code: 1, stdout: '', stderr: 'bad wav' } : base(cmd, args, o));
  const r = withFake('ok', () => voiceover({ scriptPath: script, outDir: out, cwd: d, run }));
  assert.deepEqual(r.lines.map((l) => [l.engine, l.wer]), [['say', null], ['qwen-small', 0]]);
});

test('voiceover leaves a .gitignore of * in the output folder', (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg missing');
  const { script, out, d } = setup();
  withFake('ok', () => voiceover({ scriptPath: script, outDir: out, cwd: d, requested: 'qwen-small', run: vis('none') }));
  assert.equal(readFileSync(join(out, '.gitignore'), 'utf8'), '*\n');
});

test('wordErrorRate treats digits and number words alike', () => {
  assert.equal(wordErrorRate('Twenty buyers saved 3 searches', '20 buyers saved three searches'), 0);
  assert.equal(wordErrorRate('one hundred twenty one homes', '121 homes'), 0);
  assert.equal(wordErrorRate('two thousand five hundred', '2500'), 0);
  assert.equal(wordErrorRate('one two three', '1 2 3'), 0);
  assert.ok(wordErrorRate('twenty buyers', '21 buyers') > 0);
});

test('the reference transcript goes to the engine as a file path, never as text', (t) => {
  if (!hasFfmpeg() || !haveSay()) return t.skip('ffmpeg or say missing');
  const { script, out, d } = setup();
  const home = mkdtempSync(join(tmpdir(), 'media-home-'));
  const vdir = join(home, '.config', 'ak-demo', 'voice');
  mkdirSync(vdir, { recursive: true });
  writeFileSync(join(vdir, 'ref20.wav'), 'x');
  writeFileSync(join(vdir, 'ref20.txt'), 'zebra secret transcript words');
  const calls = [];
  const base = vis('none');
  const run = (cmd, args, o) => { calls.push([cmd, ...args]); return /python|venv|pip/.test(cmd + args.join(' ')) ? { code: 0, stdout: '', stderr: '' } : base(cmd, args, o); };
  const prev = process.env.HOME; process.env.HOME = home;
  try { voiceover({ scriptPath: script, outDir: out, cwd: d, run }); } finally { process.env.HOME = prev; }
  const synth = calls.find((c) => c.includes('synth'));
  assert.ok(synth, 'synth was called');
  assert.equal(synth[synth.indexOf('--ref-text-file') + 1], join(vdir, 'ref20.txt'));
  assert.ok(!synth.includes('--ref-text'));
  assert.ok(!synth.join(' ').includes('zebra'));
});

test('AK_MEDIA_PYTHON overrides the python used to build the venv', () => {
  const home = mkdtempSync(join(tmpdir(), 'media-home-'));
  const calls = [];
  const prevH = process.env.HOME; const prevP = process.env.AK_MEDIA_PYTHON;
  process.env.HOME = home; process.env.AK_MEDIA_PYTHON = '/custom/python9';
  try { ensureVenv((cmd, args) => { calls.push([cmd, ...args]); return { code: 0, stdout: '', stderr: '' }; }); }
  finally { process.env.HOME = prevH; if (prevP === undefined) delete process.env.AK_MEDIA_PYTHON; else process.env.AK_MEDIA_PYTHON = prevP; }
  assert.equal(calls[0][0], '/custom/python9');
});
