import { join } from 'node:path';
import { runCmd } from '../lib/run.mjs';

// A 3 s test-pattern clip, 25 fps, no audio.
export function makeClip(dir, seconds = 3) {
  const path = join(dir, 'clip.mp4');
  const r = runCmd('ffmpeg', ['-y', '-f', 'lavfi', '-i', `testsrc=size=640x360:rate=25:duration=${seconds}`,
    '-pix_fmt', 'yuv420p', path]);
  if (r.code !== 0) throw new Error(r.stderr);
  return path;
}

// A sine-wave WAV of the given length.
export function makeWav(dir, seconds = 4, name = 'voice.wav') {
  const path = join(dir, name);
  const r = runCmd('ffmpeg', ['-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, path]);
  if (r.code !== 0) throw new Error(r.stderr);
  return path;
}
