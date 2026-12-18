import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { runCmd, probeDuration, hasFfmpeg } from '../lib/run.mjs';
import { assemble } from '../lib/assemble.mjs';
import { makeClip, makeWav } from './helpers.mjs';

const streams = (p) => JSON.parse(runCmd('ffprobe', ['-v', 'error', '-show_entries',
  'stream=codec_name,codec_type,width,height,pix_fmt,r_frame_rate,sample_rate', '-of', 'json', p]).stdout).streams;

test('one clip scene with narration: 4.6 s, h264 1280x720, aac, gif', (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg missing');
  const d = mkdtempSync(join(tmpdir(), 'media-asm-'));
  const clip = makeClip(d, 3); const wav = makeWav(d, 4);
  const out = join(d, 'out');
  const r = assemble({ scenes: [{ id: 's1', clip: { path: clip, inS: 0, outS: 3 }, narration: wav }] }, out);
  assert.ok(Math.abs(probeDuration(r.mp4) - 4.6) < 0.1, `got ${probeDuration(r.mp4)}`);
  const s = streams(r.mp4);
  const v = s.find((x) => x.codec_type === 'video'); const a = s.find((x) => x.codec_type === 'audio');
  assert.equal(v.codec_name, 'h264'); assert.equal(v.width, 1280); assert.equal(v.height, 720);
  assert.equal(v.pix_fmt, 'yuv420p'); assert.equal(a.codec_name, 'aac'); assert.equal(a.sample_rate, '48000');
  assert.ok(existsSync(r.gif));
  assert.equal(basename(r.mp4), 'demo.mp4');
  assert.equal(basename(r.gif), 'demo.gif');
  assert.ok(probeDuration(r.gif) <= 12);
  assert.ok(Math.abs(r.seconds - 4.6) < 0.1);
});

test('a still plus a silent scene still joins, every scene with audio', (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg missing');
  const d = mkdtempSync(join(tmpdir(), 'media-asm-'));
  const clip = makeClip(d, 2); const wav = makeWav(d, 1);
  const png = join(d, 'still.png');
  runCmd('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=800x800', '-frames:v', '1', png]);
  const r = assemble({ scenes: [
    { id: 'a', still: { path: png, seconds: 2 }, narration: wav },
    { id: 'b', clip: { path: clip, inS: 0, outS: 2 } },
  ] }, join(d, 'out'));
  assert.ok(Math.abs(probeDuration(r.mp4) - 4.0) < 0.15, `got ${probeDuration(r.mp4)}`);
  assert.ok(streams(r.mp4).some((x) => x.codec_type === 'audio'));
});

test('assemble leaves a .gitignore of * in the output folder', (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg missing');
  const d = mkdtempSync(join(tmpdir(), 'media-asm-'));
  const clip = makeClip(d, 2);
  const out = join(d, 'out');
  assemble({ scenes: [{ id: 'a', clip: { path: clip, inS: 0, outS: 2 } }] }, out);
  assert.equal(readFileSync(join(out, '.gitignore'), 'utf8'), '*\n');
});

test('a clip scene without inS and outS uses the whole clip', (t) => {
  if (!hasFfmpeg()) return t.skip('ffmpeg missing');
  const d = mkdtempSync(join(tmpdir(), 'media-asm-'));
  const clip = makeClip(d, 2);
  const r = assemble({ scenes: [{ id: 'a', clip: { path: clip } }] }, join(d, 'out'));
  assert.ok(Math.abs(probeDuration(r.mp4) - 2) < 0.15, `got ${probeDuration(r.mp4)}`);
});
