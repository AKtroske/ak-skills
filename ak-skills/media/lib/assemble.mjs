import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runCmd, probeDuration } from './run.mjs';
import { sceneLengths } from './timeline.mjs';
import { ensureIgnored } from './fsutil.mjs';

const NORM = 'fps=25,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p';
const AUDIO_OUT = ['-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2'];
const VIDEO_OUT = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '25'];

function ff(args) {
  const r = runCmd('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args]);
  if (r.code !== 0) throw new Error(`ffmpeg failed: ${r.stderr.trim()}`);
}

const num = (n) => String(Number(n.toFixed(3)));

function sceneInput(scene) {
  if (scene.clip) {
    const { path } = scene.clip;
    const inS = Number.isFinite(scene.clip.inS) ? scene.clip.inS : 0;
    const outS = Number.isFinite(scene.clip.outS) ? scene.clip.outS : probeDuration(path);
    return { args: ['-ss', num(inS), '-t', num(outS - inS), '-i', path], clipS: outS - inS };
  }
  if (scene.still) {
    return { args: ['-loop', '1', '-framerate', '25', '-t', num(scene.still.seconds), '-i', scene.still.path], stillS: scene.still.seconds };
  }
  throw new Error(`scene ${scene.id}: needs a clip or a still`);
}

export function assemble(plan, outDir) {
  if (!plan?.scenes?.length) throw new Error('plan has no scenes');
  outDir = resolve(outDir);
  const work = join(outDir, 'work');
  mkdirSync(work, { recursive: true });
  ensureIgnored(outDir);

  const inputs = plan.scenes.map(sceneInput);
  const lengths = sceneLengths(plan.scenes.map((s, i) => ({
    narrationS: s.narration ? probeDuration(s.narration) : null,
    clipS: inputs[i].clipS ?? null,
    stillS: inputs[i].stillS,
  })));

  const segs = plan.scenes.map((scene, i) => {
    const len = lengths[i];
    const seg = join(work, `scene-${String(i).padStart(3, '0')}.mp4`);
    const vin = inputs[i].args;
    const ain = scene.narration
      ? ['-i', scene.narration]
      : ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'];
    const vf = `[0:v]${NORM},tpad=stop_mode=clone:stop_duration=${num(len + 1)},trim=duration=${num(len)},setpts=PTS-STARTPTS[v]`;
    const af = `[1:a]aresample=48000,apad,atrim=duration=${num(len)},asetpts=PTS-STARTPTS[a]`;
    ff([...vin, ...ain, '-filter_complex', `${vf};${af}`, '-map', '[v]', '-map', '[a]',
      ...VIDEO_OUT, ...AUDIO_OUT, '-t', num(len), seg]);
    return seg;
  });

  const list = join(work, 'concat.txt');
  writeFileSync(list, segs.map((s) => `file '${s.replaceAll("'", "'\\''")}'`).join('\n') + '\n');
  const mp4 = join(outDir, 'demo.mp4');
  ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', mp4]);

  const gif = join(outDir, 'demo.gif');
  ff(['-t', '11.5', '-i', mp4, '-an', '-filter_complex',
    'fps=8,scale=640:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse', gif]);

  if (!existsSync(mp4) || !existsSync(gif)) throw new Error('assembly produced no output');
  return { mp4, gif, seconds: probeDuration(mp4) };
}
