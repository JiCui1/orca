// "Allow similar commands": turns one approved command into allow patterns
// for the same program + subcommand, e.g.
//   php artisan queue:failed --queue=x   ->  `php artisan queue:failed`, `php artisan queue:failed *`
//   git status && git rev-parse HEAD     ->  `git status`, `git status *`, `git rev-parse`, `git rev-parse *`
// Both harnesses check each part of a `&&` / `|` chain on its own, so
// `git status *` never allows `git status && rm x`.
//
// Refused (null: the human can still approve the exact command):
// - programs that delete, move, download, run code or reach other machines
//   (a pattern like `rm *` or `php *` would allow anything)
// - test runs, migrations, seeding and anything that works through queued
//   jobs (sending mails again etc.): each run deserves a look
// - redirects, substitutions and other shell tricks

/** Programs whose "similar" pattern would allow far more than the approved command. */
const BROAD = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'ln', 'chmod', 'chown', 'dd', 'truncate', 'kill', 'pkill', 'killall',
  'curl', 'wget', 'ssh', 'scp', 'rsync', 'nc', 'sh', 'bash', 'zsh', 'fish', 'eval', 'exec', 'xargs',
  'sudo', 'env', 'nohup', 'timeout', 'time', 'watch', 'node', 'deno', 'bun', 'python', 'python3',
  'ruby', 'perl', 'php', 'npx', 'docker', 'kubectl', 'mysql', 'psql', 'sqlite3', 'redis-cli', 'mongo',
  'mongosh', 'open', 'osascript', 'tee', 'sed', 'awk', 'find', 'git',
]);

/** Programs whose first word after them is a subcommand worth keeping (`git status`, `npm run build`). */
const WITH_SUB = new Set(['git', 'npm', 'pnpm', 'yarn', 'composer', 'cargo', 'go', 'make', 'bundle']);
/** git subcommands that only read. Others (branch -D, rm, restore, apply…) are approved one at a time. */
const GIT_READ = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'describe', 'cat-file',
  'merge-base', 'shortlog', 'rev-list', 'name-rev', 'for-each-ref', 'reflog', 'whatchanged', 'check-ignore',
]);
/** Interpreter + script pairs that act like one program (`php artisan <cmd>`). */
const WITH_SCRIPT: Record<string, string[]> = { php: ['artisan', 'vendor/bin/phpstan', 'vendor/bin/pint'], npx: ['tsc', 'eslint', 'prettier'] };

/** Each run of these deserves a look: tests, schema/data changes, jobs that send mail, tinker. */
const EACH_TIME = /\b(test|tests|phpunit|pest|rspec|pytest|vitest|jest|dusk|migrate|db:|seed|tinker|queue:(work|listen|retry|flush|clear|forget|restart)|schedule:run|horizon|install|uninstall|remove|require|update|upgrade|publish|deploy|run-script)\b/;

const SHELL_TRICKS = /[<>`$(){}]|\\\n/;

/** The program + subcommand words of one simple command, or null if it can't be generalized. */
function prefixOf(part: string): string | null {
  const words = part.trim().split(/\s+/);
  const prog = words[0];
  if (!prog || /[=/]/.test(prog)) return null; // VAR=x cmd, ./script
  const script = WITH_SCRIPT[prog];
  if (script) {
    const s = words[1];
    if (!s || !script.includes(s)) return null;
    if (s !== 'artisan') return `${prog} ${s}`;
    // Always with the artisan command: `php artisan *` would allow every command.
    const sub = words[2];
    return sub && /^[a-z][\w:-]*$/i.test(sub) ? `${prog} ${s} ${sub}` : null;
  }
  if (WITH_SUB.has(prog)) {
    const sub = words[1];
    if (!sub || !/^[a-z][\w:-]*$/i.test(sub)) return null;
    if (prog === 'git' && !GIT_READ.has(sub)) return null;
    const run = prog !== 'git' && (sub === 'run' || sub === 'exec') ? words[2] : null;
    if (run !== null) return run && /^[\w:.-]+$/.test(run) ? `${prog} ${sub} ${run}` : null;
    return `${prog} ${sub}`;
  }
  if (BROAD.has(prog)) return null;
  return prog;
}

/** Allow patterns for "this and similar commands", or null if that would be too broad. */
export function similarPatterns(command: string): string[] | null {
  if (SHELL_TRICKS.test(command) || EACH_TIME.test(command)) return null;
  const parts = command.split(/&&|\|\||;|\|/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const out: string[] = [];
  for (const part of parts) {
    const prefix = prefixOf(part);
    if (!prefix) return null;
    out.push(prefix, `${prefix} *`);
  }
  return [...new Set(out)];
}
