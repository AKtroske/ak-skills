import { spawnSync } from 'node:child_process';

// Run a command with an argument array (never a shell string). Never throws on a non-zero exit.
export function runCmd(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeoutS ? opts.timeoutS * 1000 : undefined,
  });
  if (r.error) return { code: r.status ?? 127, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${r.error.message}` };
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function hasFfmpeg() {
  return runCmd('ffmpeg', ['-version']).code === 0 && runCmd('ffprobe', ['-version']).code === 0;
}

export function probeDuration(path) {
  const r = runCmd('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path]);
  const s = parseFloat(r.stdout);
  if (r.code !== 0 || !Number.isFinite(s)) throw new Error(`ffprobe failed for ${path}: ${r.stderr.trim()}`);
  return s;
}
