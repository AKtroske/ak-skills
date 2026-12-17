import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCmd, probeDuration } from './run.mjs';
import { assemble } from './assemble.mjs';
import { PAD_S } from './timeline.mjs';
import { ensureIgnored } from './fsutil.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TTS_PY = join(HERE, '..', 'tts.py');
const python = () => process.env.AK_MEDIA_PYTHON || '/opt/homebrew/bin/python3.13';
const MLX_AUDIO = 'mlx-audio==0.6.12';
const MODELS = {
  'qwen-small': 'mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16',
  'qwen-large': 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16',
};
const STT_MODEL = 'mlx-community/parakeet-tdt-0.6b-v3';
const WER_LIMIT = 0.10;
const LOUDNORM = 'loudnorm=I=-16:TP=-1.5';

const voiceDir = () => join(homedir(), '.config', 'ak-demo', 'voice');
const venvDir = () => join(homedir(), '.cache', 'ak-demo', 'venv');

// 'private' | 'public' | 'none' (not in a repo) | 'unknown' (cannot tell: treated like public).
export function repoVisibility(cwd, run = runCmd) {
  if (run('git', ['rev-parse', '--is-inside-work-tree'], { cwd }).code !== 0) return 'none';
  const r = run('gh', ['repo', 'view', '--json', 'visibility', '-q', '.visibility'], { cwd });
  if (r.code !== 0) return 'unknown';
  const v = r.stdout.trim().toUpperCase();
  return v === 'PRIVATE' ? 'private' : v === 'PUBLIC' ? 'public' : 'unknown';
}

// The cloned voice only ever leaves the machine's private context: public and unknown get `say`.
export function pickEngine({ visibility, requested }) {
  if (visibility !== 'private' && visibility !== 'none') return 'say';
  if (requested === 'say') return 'say';
  return requested === 'qwen-large' ? 'qwen-large' : 'qwen-small';
}

const UNITS = Object.fromEntries('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ').map((w, i) => [w, i]));
const TENS = Object.fromEntries('twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').map((w, i) => [w, (i + 2) * 10]));

// Number words become digits so "twenty one" and "21" compare equal. Small on purpose: up to the thousands.
function numberWordsToDigits(tokens) {
  const out = [];
  let cur = 0; let total = 0; let kind = null; // kind: last number word seen, or null when no number is open
  const flush = () => { if (kind) out.push(String(total + cur)); cur = 0; total = 0; kind = null; };
  for (const t of tokens) {
    if (t in UNITS && (kind === null || kind === 'tens' || kind === 'hundred' || kind === 'thousand')) {
      cur += UNITS[t];
      kind = 'unit';
    } else if (t in TENS && (kind === null || kind === 'hundred' || kind === 'thousand')) {
      cur += TENS[t]; kind = 'tens';
    } else if (t === 'hundred' && (kind === 'unit' || kind === 'tens')) {
      cur = (cur || 1) * 100; kind = 'hundred';
    } else if (t === 'thousand' && kind) {
      total += (cur || 1) * 1000; cur = 0; kind = 'thousand';
    } else {
      flush();
      if (t in UNITS) { cur = UNITS[t]; kind = 'unit'; }
      else if (t in TENS) { cur = TENS[t]; kind = 'tens'; }
      else out.push(t);
    }
  }
  flush();
  return out;
}

const words = (s) => numberWordsToDigits(s.toLowerCase().replace(/(\d),(?=\d{3})/g, '$1')
  .replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean));

// Word-level edit distance over the reference length.
export function wordErrorRate(ref, hyp) {
  const r = words(ref); const h = words(hyp);
  if (!r.length) return h.length ? 1 : 0;
  let prev = Array.from({ length: h.length + 1 }, (_, j) => j);
  for (let i = 1; i <= r.length; i++) {
    const cur = [i];
    for (let j = 1; j <= h.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r[i - 1] === h[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[h.length] / r.length;
}

export function ensureVenv(run = runCmd) {
  const py = join(venvDir(), 'bin', 'python');
  if (existsSync(py) && run(py, ['-c', 'import mlx_audio']).code === 0) return py;
  mkdirSync(dirname(venvDir()), { recursive: true });
  const PYTHON = python();
  let r = run(PYTHON, ['-m', 'venv', venvDir()]);
  if (r.code !== 0) throw new Error(`could not create the voice venv with ${PYTHON}: ${r.stderr.trim()}`);
  r = run(py, ['-m', 'pip', 'install', '-q', MLX_AUDIO]);
  if (r.code !== 0) throw new Error(`pip install ${MLX_AUDIO} failed: ${r.stderr.trim()}`);
  return py;
}

function parseScript(path) {
  const lines = readFileSync(path, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const i = l.indexOf('|');
      if (i < 1) throw new Error(`script line needs "id|text": ${l.slice(0, 40)}`);
      return { id: l.slice(0, i).trim(), text: l.slice(i + 1).trim() };
    });
  if (!lines.length) throw new Error('script has no lines');
  return lines;
}

function ffmpeg(run, args) {
  const r = run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args]);
  if (r.code !== 0) throw new Error(`ffmpeg failed: ${r.stderr.trim()}`);
}

// Fake engine (tests): sine WAVs and canned transcripts, no models.
function fakeSynth(mode, lines, rawDir, run) {
  if (mode === 'fail') return { code: 1 };
  for (const l of lines) {
    ffmpeg(run, ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', join(rawDir, `${l.id}.wav`)]);
  }
  return { code: 0 };
}
const fakeCheck = (mode, lines) => Object.fromEntries(lines.map((l) => [l.id, mode === 'garble' ? 'completely different words' : l.text]));

// Run the model once over `lines`; returns {id: wer} for the lines that got audio.
function cloneRound({ engine, lines, work, rawDir, run, ref }) {
  const fake = process.env.AK_MEDIA_FAKE_TTS;
  writeFileSync(join(work, 'lines.json'), JSON.stringify(lines));
  for (const l of lines) rmSync(join(rawDir, `${l.id}.wav`), { force: true });
  let transcripts;
  if (fake) {
    fakeSynth(fake, lines, rawDir, run);
    const have = lines.filter((l) => existsSync(join(rawDir, `${l.id}.wav`)));
    transcripts = fakeCheck(fake, have);
  } else {
    const py = ensureVenv(run);
    run(py, [TTS_PY, 'synth', '--model', MODELS[engine], '--ref-wav', ref.wav, '--ref-text-file', ref.textFile,
      '--lines', join(work, 'lines.json'), '--out', rawDir]);
    const have = lines.filter((l) => existsSync(join(rawDir, `${l.id}.wav`)));
    if (!have.length) return {};
    writeFileSync(join(work, 'have.json'), JSON.stringify(have));
    const c = run(py, [TTS_PY, 'check', '--lines', join(work, 'have.json'), '--dir', rawDir, '--model', STT_MODEL]);
    if (c.code !== 0) return {}; // unchecked audio is not trusted
    try { transcripts = JSON.parse(c.stdout.trim().split('\n').pop()); } catch { return {}; }
  }
  const out = {};
  for (const l of lines) if (transcripts[l.id] != null) out[l.id] = wordErrorRate(l.text, transcripts[l.id]);
  return out;
}

function sayLine(run, line, work, dest) {
  const aiff = join(work, `${line.id}.aiff`);
  const r = run('say', ['-v', 'Samantha', '-r', '178', '-o', aiff, line.text]);
  if (r.code !== 0) throw new Error(`say failed for line ${line.id}: ${r.stderr.trim()}`);
  ffmpeg(run, ['-i', aiff, '-af', LOUDNORM, '-ar', '24000', '-ac', '1', dest]);
}

export function voiceover({ scriptPath, outDir, cwd, requested, run = runCmd }) {
  const lines = parseScript(scriptPath);
  outDir = resolve(outDir);
  const work = join(outDir, 'work');
  const rawDir = join(work, 'raw');
  mkdirSync(rawDir, { recursive: true });
  ensureIgnored(outDir);

  const visibility = repoVisibility(cwd ?? process.cwd(), run);
  let engine = pickEngine({ visibility, requested });

  // The reference voice is read from the user's config dir and never copied anywhere.
  let ref = null;
  if (engine !== 'say' && !process.env.AK_MEDIA_FAKE_TTS) {
    const wav = join(voiceDir(), 'ref20.wav'); const txt = join(voiceDir(), 'ref20.txt');
    if (existsSync(wav) && existsSync(txt)) ref = { wav, textFile: txt };
    else engine = 'say';
  }

  const state = new Map(lines.map((l) => [l.id, { engine: 'say', wer: null }]));
  if (engine !== 'say') {
    let pending = lines;
    for (let round = 0; round < 2 && pending.length; round++) {
      let wers;
      try {
        wers = cloneRound({ engine, lines: pending, work, rawDir, run, ref });
      } catch (e) {
        // Setup (venv, pip) or synthesis broke: every pending line takes the simpler step.
        console.error(`voiceover: clone engine failed, using say: ${e.message}`);
        break;
      }
      for (const l of pending) {
        if (wers[l.id] != null && wers[l.id] <= WER_LIMIT) state.set(l.id, { engine, wer: wers[l.id] });
      }
      const failedAll = Object.keys(wers).length === 0;
      pending = pending.filter((l) => state.get(l.id).engine === 'say');
      if (failedAll) break; // the engine produced nothing: a redo would fail the same way
    }
  }

  const out = lines.map((l) => {
    const s = state.get(l.id);
    const wav = join(outDir, `${l.id}.wav`);
    if (s.engine !== 'say') {
      try {
        ffmpeg(run, ['-i', join(rawDir, `${l.id}.wav`), '-af', LOUDNORM, '-ar', '24000', '-ac', '1', wav]);
      } catch (e) {
        console.error(`voiceover: line ${l.id} clone audio unusable, using say: ${e.message}`);
        s.engine = 'say'; s.wer = null;
      }
    }
    if (s.engine === 'say') sayLine(run, l, work, wav);
    return { id: l.id, wav, seconds: probeDuration(wav), engine: s.engine, wer: s.wer };
  });
  writeFileSync(join(outDir, 'lengths.json'), JSON.stringify({ lines: out }, null, 2));
  return { lines: out };
}

// One scene per line: the video from that line's start time to the next one, with the narration on it.
export function narrateOver({ lines }, videoPath, times, outDir) {
  const total = probeDuration(videoPath);
  const starts = lines.map((l) => {
    if (typeof times[l.id] !== 'number') throw new Error(`times.json has no start for line ${l.id}`);
    return times[l.id];
  });
  const scenes = lines.map((l, i) => {
    const inS = starts[i];
    const outS = Math.min(total, i + 1 < lines.length ? starts[i + 1] : inS + l.seconds + PAD_S);
    if (outS <= inS) throw new Error(`line ${l.id}: start ${inS}s is past the end of the video`);
    return { id: l.id, clip: { path: videoPath, inS, outS }, narration: l.wav };
  });
  return assemble({ scenes }, outDir);
}
