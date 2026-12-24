// The files in a run folder that only the factory CLI writes. The guard refuses the Write family
// on them for everyone; the other files in the folder are each written by one kind of agent, and
// the guard allows only that agent (see AGENT_RUN_WRITES in guard.mjs). One list, so the guard and
// the CLI cannot drift: the guard test walks a whole run and fails on any file that is neither
// listed here nor agent-written. `tasks-validated.json` is the plan the run enforces, copied from
// the planner's `tasks.json` when it validates; `plan-dispatch.json` records the planner dispatch
// whose draft alone may be adopted; `tasks-before-shape.json`
// keeps the valid draft the planner was asked to reshape; `profile.json` is the profile frozen at lock.
export const OWNED_RUN_FILES = [
  'run.json', 'lock.json', 'actions.jsonl', 'log.jsonl', 'guard.log', 'plan-attempts.jsonl',
  'decisions.md', 'outstanding.md', 'pr-body.md', 'facts.json', 'gaps.json', 'spec.html',
  'tasks-validated.json', 'tasks-before-shape.json', 'plan-dispatch.json', 'profile.json', 'usage.jsonl',
];

// Packets the CLI assembles at the top of the run folder for the planner and the decider, and
// the cached output of the profile's context command.
export const OWNED_RUN_PATTERNS = [/^(planner|decider)-[\w.-]+\.md$/, /^context-[0-9a-f]{16}\.md$/];

// Folders the CLI fills: final-round results and logs, the evidence the checkers record, and the
// state and stray patches of a pool of tasks written at the same time.
export const OWNED_RUN_DIRS = ['final', 'evidence', 'pool'];

// Names inside tasks/<T>/. `checks-<n>` is both the result file and the folder of its logs.
// `amend-<n>` records a correction of the task's paths, made for decision <n>. The pool's own:
// `held.patch` is the task's work while it is out of the tree, `returned-<n>` marks that the
// worker of pool attempt <n> returned, `solo.json` keeps the task out of later pools, and
// `unapplied-<n>.patch` is held work that could not be put back.
export const OWNED_TASK_FILES = [
  /^checks-\d+(\.json)?$/, /^review-\d+\.json$/, /^review-packet-\d+\.md$/, /^decision-\d+\.json$/,
  /^done\.json$/, /^packet-\d+\.md$/, /^judge-\d+-[\w.-]+\.md$/, /^parked\.patch$/, /^amend-\d+\.json$/, /^revived-\d+\.json$/,
  /^held\.patch$/, /^unapplied-\d+\.patch$/, /^returned-\d+\.json$/, /^solo\.json$/,
];

// `rel` is a path relative to the run folder, with `/` or the platform separator.
export function isFactoryOwned(rel) {
  // Lower-cased: a case-insensitive file system treats `Run.json` as `run.json`.
  const parts = rel.split(/[\\/]+/).filter(Boolean).map((p) => p.normalize('NFC').toLowerCase());
  if (parts.length === 0) return false;
  if (parts.length === 1 && (OWNED_RUN_FILES.includes(parts[0]) || OWNED_RUN_PATTERNS.some((re) => re.test(parts[0])))) return true;
  if (OWNED_RUN_DIRS.includes(parts[0]) && parts.length > 1) return true;
  if (parts[0] === 'tasks' && parts.length >= 3) return OWNED_TASK_FILES.some((re) => re.test(parts[2]));
  return false;
}
