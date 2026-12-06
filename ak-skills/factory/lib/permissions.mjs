import { resolve } from 'node:path';

// Allow rules a user can paste into their own settings. This only builds them; nothing here, or
// in the `permissions` verb, writes a settings file.
export function allowRules(profile, home, repo) {
  const rules = ['Bash(factory *)'];
  const notes = [];
  const prefixed = new Set();
  for (const [name, checker] of Object.entries(profile.checkers ?? {})) {
    const cmd = typeof checker?.cmd === 'string' ? checker.cmd : '';
    const prefix = cmd.split('{')[0].trim();
    if (!prefix) {
      notes.push(`checker ${name}: its command starts with a placeholder, so no wildcard rule can be offered for it; each of its commands needs its own approval`);
      continue;
    }
    prefixed.add(name);
    rules.push(`Bash(${prefix} *)`);
  }
  // A checker with no wildcard rule can still be approved one exact command at a time: the
  // commands its standing checks run are known.
  for (const s of profile.standing ?? []) {
    const checker = profile.checkers?.[s.checker];
    if (prefixed.has(s.checker) || typeof checker?.cmd !== 'string') continue;
    const command = checker.cmd.replaceAll('{ref}', s.ref ?? '').replaceAll('{id}', s.id ?? '').trim();
    if (!command) {
      notes.push(`standing check ${s.id}: its command is empty once {ref} and {id} are filled in, so no exact rule was made for it`);
      continue;
    }
    if (command.includes('{')) {
      notes.push(`standing check ${s.id}: its command still has a placeholder after filling in {ref} and {id}, so no exact rule was made for it`);
      continue;
    }
    rules.push(`Bash(${command})`);
  }
  // `//` before an absolute path is Claude Code's syntax for "from the filesystem root".
  const abs = (...p) => `/${resolve(home, ...p)}`;
  rules.push(`Edit(${abs('runs', repo)}/**)`, `Edit(${abs('worktrees', repo)}/**)`);
  return { rules: [...new Set(rules)], notes };
}
