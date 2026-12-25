// The three-tier command policy for agents:
//   allow -> runs unattended
//   ask   -> refused in the headless run, recorded as an approval for the human
//   deny  -> always refused; the agent is told it is not allowed
//
// This is a guardrail, not a sandbox: pattern matching on command strings
// can be bypassed (e.g. by writing a script and running it). OS-level
// sandboxing is a later phase.

/** Read-only commands safe to run unattended. Patterns use `*` wildcards. */
export const DEFAULT_ALLOW: readonly string[] = [
  'ls', 'ls *',
  'pwd',
  'cat *', 'head *', 'tail *', 'wc *',
  'grep *', 'rg *',
  'stat *', 'du *', 'tree', 'diff *', 'which *', 'basename *', 'dirname *', 'realpath *',
  'git status', 'git status *',
  'git diff', 'git diff *',
  'git log', 'git log *',
  'git stash list', 'git stash list *', 'git stash show', 'git stash show *', // read-only (agents check for leftovers)
  'git show', 'git show *',
  'git branch', 'git branch --show-current', 'git branch -a', 'git branch -r', 'git branch --list *', 'git branch --contains *',
  'git grep *',
  'git rev-parse *', 'git ls-files', 'git ls-files *', 'git ls-tree *', 'git blame *', 'git describe', 'git describe *',
  'git cat-file *', 'git merge-base *', 'git rev-list *', 'git shortlog *', 'git name-rev *', 'git for-each-ref *',
  'git reflog', 'git check-ignore *',
  'git fetch', 'git fetch *', // updates remote-tracking refs only
  'php -l *', // syntax check, runs nothing
  'php -v', 'php --version', 'node --version', 'node -v', 'composer show', 'composer show *', 'composer validate', 'composer validate *', 'composer outdated', 'composer outdated *', 'npm ls', 'npm ls *',
  'php artisan --version', 'php artisan route:list', 'php artisan route:list *',
  // Read-only checks and local builds (no network, no database):
  'php artisan list', 'php artisan about', 'php artisan config:show *', 'php artisan view:clear', 'php artisan make:*',
  'composer dump-autoload', 'composer dump-autoload *',
  'vendor/bin/pint --test', 'vendor/bin/pint --test *', 'vendor/bin/phpstan *', 'vendor/bin/phpstan',
  'npm run build', 'npm run lint', 'npm run lint *', 'npm run type-check', 'npm run typecheck',
  'pnpm run build', 'pnpm build', 'pnpm lint', 'yarn build', 'yarn lint',
  'npx tsc --noEmit', 'npx tsc --noEmit *', 'npx vue-tsc --noEmit', 'npx vue-tsc --noEmit *', 'npx eslint *', 'npx prettier --check *',
];

/**
 * Test commands an agent may run unattended once orca vouches for them
 * (scheduler/dispatch.ts): the project's own verification commands when you
 * confirmed them (auto mode), and Laravel's test runners when Laravel itself
 * said the tests use a test database (scheduler/test-db-step.ts).
 */
export function trustedTestRules(opts: { verification: readonly string[]; laravelTestDb: boolean }): string[] {
  const out: string[] = [];
  for (const c of opts.verification) if (!DEFAULT_DENY.some((d) => matchesPattern(c, d))) out.push(c, `${c} *`);
  if (opts.laravelTestDb) out.push('php artisan test', 'php artisan test *', 'vendor/bin/phpunit', 'vendor/bin/phpunit *', 'vendor/bin/pest', 'vendor/bin/pest *', 'php artisan migrate --env=testing', 'php artisan migrate --env=testing *');
  return out;
}

/** Never allowed, even with approval: orca or the human does these. */
export const DEFAULT_DENY: readonly string[] = [
  'git commit*', 'git push*', 'git reset*', 'git checkout*', 'git switch*',
  'git rebase*', 'git merge*', 'git worktree*', 'git clean*',
  // Every git stash that changes something; list and show only read.
  'git stash', 'git stash -*', 'git stash push*', 'git stash save*', 'git stash pop*', 'git stash apply*', 'git stash drop*', 'git stash clear*', 'git stash create*', 'git stash store*', 'git stash branch*',
  'git remote*', 'git config*',
  'sudo *',
  'rm -rf /*', 'rm -rf ~*',
  'php artisan migrate:fresh*', 'php artisan migrate:reset*', 'php artisan db:wipe*',
  // A deploy command (npm run deploy, artisan deploy, deploy:prod, deploy.sh), not a path like deploy/app.service.
  '* deploy', '* deploy *', '* deploy:*', '*deploy.sh*',
];

/** Commands a read-only reviewer may run: the read-only defaults without network (git fetch). Everything else is refused. */
export function reviewRules(): BashRules {
  return { allow: DEFAULT_ALLOW.filter((p) => !p.startsWith('git fetch')), deny: [...DEFAULT_DENY] };
}

export interface PolicyInput {
  projectAllow: readonly string[];
  projectDeny: readonly string[];
  /** Patterns the human approved with --always. */
  approvedRules: readonly string[];
}

export interface BashRules {
  allow: string[];
  deny: string[];
}

export function bashRules(p: PolicyInput): BashRules {
  return {
    allow: [...new Set([...DEFAULT_ALLOW, ...p.projectAllow, ...p.approvedRules])],
    deny: [...new Set([...DEFAULT_DENY, ...p.projectDeny])],
  };
}

/**
 * OpenCode permission config. OpenCode applies the last matching pattern,
 * so the order is: ask everything, then allow-list, then deny-list.
 * File edits are allowed inside the worktree only (external_directory deny).
 */
export function openCodePermission(rules: BashRules): Record<string, unknown> {
  const bash: Record<string, string> = { '*': 'ask' };
  for (const p of rules.allow) bash[p] = 'allow';
  for (const p of rules.deny) bash[p] = 'deny';
  return {
    edit: 'allow',
    read: 'allow',
    glob: 'allow',
    grep: 'allow',
    list: 'allow',
    external_directory: 'deny',
    webfetch: 'ask',
    bash,
  };
}

/** Same matching semantics as the patterns above: `*` matches anything. */
export function matchesPattern(command: string, pattern: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map(escapeRegex).join('.*')}$`, 's');
  return re.test(command.trim());
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isDenied(command: string, rules: BashRules): boolean {
  return rules.deny.some((p) => matchesPattern(command, p));
}
