// Fewer approval prompts (policy/approval-hints.ts, trustedTestRules): why a
// command needs you, how often you said yes before, rules worth adding, and
// tests an agent may run once orca vouches for them.

import { describe, expect, it } from 'vitest';
import { addCommandRule } from '../../src/db/projects.ts';
import { decideApproval, insertApproval } from '../../src/db/approvals.ts';
import { insertRun } from '../../src/db/runs.ts';
import { commandReason, suggestRules, timesApproved } from '../../src/policy/approval-hints.ts';
import { DEFAULT_ALLOW, matchesPattern, trustedTestRules } from '../../src/policy/command-policy.ts';
import { fakeTask, makeEnv } from '../helpers.ts';

function history(env: ReturnType<typeof makeEnv>, decisions: [string, 'approved' | 'denied'][]) {
  const t = fakeTask(env, []);
  const run = insertRun(env.ctx.db, { taskId: t.id, kind: 'start', agentType: 'fake', sessionId: null, logPath: '/x', stderrPath: '/y' });
  for (const [command, status] of decisions) {
    const a = insertApproval(env.ctx.db, { taskId: t.id, runId: run.id, tool: 'Bash', command });
    decideApproval(env.ctx.db, a.id, status);
  }
  return t;
}

describe('approval hints', () => {
  it('says why a command needs you', () => {
    expect(commandReason('composer require spatie/x')).toBe('installs or changes packages');
    expect(commandReason('php artisan migrate')).toBe('touches a database');
    expect(commandReason('php artisan test --filter X')).toBe('runs tests');
    expect(commandReason('curl https://x')).toBe('reaches the network');
    expect(commandReason('php artisan queue:failed')).toBe('runs jobs that may send mail');
    expect(commandReason('php artisan optimize')).toBe('not on the allow list');
  });

  it('counts how often you approved the same kind, and suggests rules for repeats you never denied', () => {
    const env = makeEnv();
    const t = history(env, [
      ['php artisan optimize', 'approved'],
      ['php artisan optimize --except=views', 'approved'],
      ['npm run dev', 'approved'],
      ['composer require x/y', 'approved'],
      ['composer require x/z', 'approved'], // installs never qualify
      ['php artisan ide-helper:models', 'approved'],
      ['php artisan ide-helper:models -N', 'denied'], // denied once: no rule
    ]);
    expect(timesApproved(env.ctx.db, t.projectId, 'php artisan optimize --force')).toBe(2);
    expect(suggestRules(env.ctx.db, t.projectId)).toEqual([{ patterns: ['php artisan optimize', 'php artisan optimize *'], approved: 2, examples: ['php artisan optimize', 'php artisan optimize --except=views'] }]);
    addCommandRule(env.ctx.db, t.projectId, 'php artisan optimize *');
    addCommandRule(env.ctx.db, t.projectId, 'php artisan optimize');
    expect(suggestRules(env.ctx.db, t.projectId)).toEqual([]); // already a rule
  });

  it('tests orca vouches for are allowed; deny rules still win; builds and checks are allowed by default', () => {
    expect(trustedTestRules({ verification: ['php artisan test', 'npm run build'], laravelTestDb: false })).toEqual(['php artisan test', 'php artisan test *', 'npm run build', 'npm run build *']);
    const laravel = trustedTestRules({ verification: [], laravelTestDb: true });
    expect(laravel).toContain('vendor/bin/pest *');
    expect(laravel.some((p) => matchesPattern('php artisan migrate --env=testing --seed', p))).toBe(true);
    expect(laravel.some((p) => matchesPattern('php artisan migrate', p))).toBe(false); // dev database: still asks
    expect(trustedTestRules({ verification: ['git push origin x'], laravelTestDb: false })).toEqual([]);
    for (const c of ['composer dump-autoload', 'npm run build', 'vendor/bin/phpstan analyse', 'npx tsc --noEmit -p .']) expect(DEFAULT_ALLOW.some((p) => matchesPattern(c, p))).toBe(true);
    for (const c of ['composer require x', 'npm install', 'php artisan migrate']) expect(DEFAULT_ALLOW.some((p) => matchesPattern(c, p))).toBe(false);
  });
});
