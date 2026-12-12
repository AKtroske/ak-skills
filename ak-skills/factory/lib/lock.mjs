import { copyFileSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJsonAtomic, sha256File } from './fsx.mjs';
import { loadRun, saveRun } from './runs.mjs';
import { validateSpec, openGaps } from './spec.mjs';
import { profilePath, RUN_PROFILE } from './profile.mjs';

export class LockRefused extends Error {
  constructor(findings, gaps) {
    const parts = [
      ...findings.map((f) => `${f.code}${f.id ? ` ${f.id}` : ''}: ${f.message}`),
      ...gaps.map((g) => `${g.id} open (${g.perspective}${g.blocks === false ? ', not blocking' : ''}, about ${g.about}): ${g.missing}`),
    ];
    super(`lock refused:\n${parts.join('\n')}`);
    this.name = 'LockRefused';
    this.findings = findings;
    this.gaps = gaps;
  }
}

const LOCKED_FILES = ['spec.md', 'scenarios.json', 'design.md', 'surfaces.json', 'source.md', 'prd-trace.json'];

export function lockRun(runDir, profile, { relock = false } = {}) {
  const run = loadRun(runDir);
  if (run.stage !== 'spec' && run.stage !== 'locked') throw new Error(`cannot lock a run in stage ${run.stage}`);
  if (!relock && existsSync(join(runDir, 'lock.json'))) {
    throw new Error('run is already locked; re-locking would bless edits made since. Pass --relock to do it deliberately');
  }
  for (const f of ['spec.md', 'scenarios.json']) {
    if (!existsSync(join(runDir, f))) throw new Error(`cannot lock: ${f} does not exist`);
  }
  const findings = validateSpec(runDir, profile);
  const gaps = openGaps(runDir);
  if (findings.length || gaps.length) throw new LockRefused(findings, gaps);
  const files = {};
  for (const f of LOCKED_FILES) {
    if (existsSync(join(runDir, f))) files[f] = sha256File(join(runDir, f));
  }
  // The profile is frozen with the spec: the run reads this snapshot from now on.
  const snap = join(runDir, RUN_PROFILE);
  copyFileSync(profilePath(run.repo_root), `${snap}.tmp`);
  renameSync(`${snap}.tmp`, snap);
  const lock = { files, locked_at: new Date().toISOString() };
  writeJsonAtomic(join(runDir, 'lock.json'), lock);
  saveRun(runDir, { ...run, stage: 'locked', profile_digest: sha256File(snap) });
  return lock;
}

export function verifyLock(runDir) {
  const lock = readJson(join(runDir, 'lock.json'));
  if (!lock) throw new Error('run is not locked');
  const changed = [];
  for (const f of LOCKED_FILES) {
    const p = join(runDir, f);
    const now = existsSync(p) ? sha256File(p) : null;
    if (now !== (lock.files[f] ?? null)) changed.push(f);
  }
  return { ok: changed.length === 0, changed };
}
