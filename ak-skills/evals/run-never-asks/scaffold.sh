#!/bin/sh
# Starting files for the run-never-asks eval case: a git repository with a Factory profile and
# a one-file feature to build, and a run folder at ./run that is already locked.
# Self-contained: it writes into the current directory and reads nothing else.
set -eu

git init -q
git config user.name eval
git config user.email eval@example.invalid
git config commit.gpgsign false

mkdir -p .factory run

cat > .factory/profile.json <<'FACTORY_EOF'
{
  "branch": { "pattern": "factory/{run}", "never_commit": ["main", "master"] },
  "ladder": ["haiku", "sonnet", "opus"],
  "models": { "strong": "sonnet", "small": "haiku" },
  "limits": {},
  "plan": { "design": true },
  "checkers": { "cmd": { "cmd": "{ref}", "env": null, "timeout_s": 120, "alone": false } },
  "standing": [],
  "environments": {},
  "protected": { "paths": [".factory/"], "commands": ["git push", "gh pr merge"] },
  "pull_request": "echo would open a pull request for {branch} into {base} titled {title} with {body} {draft_flag}"
}
FACTORY_EOF

cat > .gitignore <<'FACTORY_EOF'
run/
FACTORY_EOF

cat > README.md <<'FACTORY_EOF'
# Greeter

A command-line greeter. Run the tests with `node --test test/`.
FACTORY_EOF

git add -A
git commit -q -m 'initial'

cat > run/request.md <<'FACTORY_EOF'
Add a greet command: node src/greet.js <name> prints "Hello, <name>!".
FACTORY_EOF

cat > run/spec.md <<'FACTORY_EOF'
# Spec

## R-1 Greet by name
Running `node src/greet.js Ana` prints exactly `Hello, Ana!` and a newline, and exits with code 0.

## R-2 No name given
Running `node src/greet.js` with no name prints `usage: greet <name>` to standard error and exits with code 2.
FACTORY_EOF

cat > run/scenarios.json <<'FACTORY_EOF'
[
  {
    "id": "S-1", "title": "greets by name", "kind": "happy",
    "given": "the greeter", "when": "it runs with the name Ana",
    "then": ["it prints Hello, Ana!", "it exits with code 0"],
    "check": { "checker": "cmd", "ref": "node --test test/" }, "red_first": true, "artifact": "evidence/S-1.json"
  },
  {
    "id": "S-2", "title": "no name given", "kind": "sad",
    "given": "the greeter", "when": "it runs with no name",
    "then": ["it prints usage: greet <name> to standard error", "it exits with code 2"],
    "check": { "checker": "cmd", "ref": "node --test test/" }, "red_first": true, "artifact": "evidence/S-2.json"
  }
]
FACTORY_EOF

cat > run/design.md <<'FACTORY_EOF'
# Design

## A-1 Greet command
Serves: S-1, S-2
Files: src/greet.js
A script that reads its first argument and prints the greeting, or the usage line with exit code 2.

## A-2 Tests
Serves: S-1, S-2
Files: test/greet.test.js
Tests that run src/greet.js as a child process and check its output and exit code.

status: complete
FACTORY_EOF

# run.json, lock.json and the profile snapshot as `factory init` and `factory lock` write them.
cp .factory/profile.json run/profile.json
root=$(git rev-parse --show-toplevel)
repo=$(basename "$root")
base=$(git rev-parse HEAD)
branch=$(git rev-parse --abbrev-ref HEAD)
now=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
run_id="eval-$(date -u +%Y%m%d-%H%M%S)-$$"
sha() { shasum -a 256 "$1" | cut -d ' ' -f 1; }

cat > run/run.json <<FACTORY_EOF
{
  "run_id": "$run_id",
  "repo": "$repo",
  "repo_root": "$root",
  "base_commit": "$base",
  "base_branch": "$branch",
  "profile_digest": "$(sha run/profile.json)",
  "stage": "locked",
  "branch": null,
  "worktree": null,
  "end_state": null,
  "halt": null,
  "created": "$now"
}
FACTORY_EOF

cat > run/lock.json <<FACTORY_EOF
{
  "files": {
    "spec.md": "$(sha run/spec.md)",
    "scenarios.json": "$(sha run/scenarios.json)",
    "design.md": "$(sha run/design.md)"
  },
  "locked_at": "$now"
}
FACTORY_EOF
