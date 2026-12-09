// "Approve similar": which commands generalize to an allow pattern, and which never do.

import { describe, expect, it } from 'vitest';
import { similarPatterns } from '../../src/policy/similar-rule.ts';

describe('similarPatterns', () => {
  it('keeps the program and its subcommand', () => {
    expect(similarPatterns('php artisan queue:failed')).toEqual(['php artisan queue:failed', 'php artisan queue:failed *']);
    expect(similarPatterns('php artisan queue:failed --queue=mail')).toEqual(['php artisan queue:failed', 'php artisan queue:failed *']);
    expect(similarPatterns('git status && git rev-parse --abbrev-ref HEAD')).toEqual(['git status', 'git status *', 'git rev-parse', 'git rev-parse *']);
    expect(similarPatterns('npm run lint -- --fix')).toEqual(['npm run lint', 'npm run lint *']);
    expect(similarPatterns('wc -l src/a.txt')).toEqual(['wc', 'wc *']);
  });

  it('refuses what would allow too much or deserves a look each time', () => {
    for (const cmd of [
      'rm -f x', 'php -r "echo 1;"', 'php artisan', 'curl https://x', 'git branch -D old', 'git restore .',
      'php artisan test', 'php artisan migrate', 'php artisan queue:retry all', 'php artisan tinker', 'npm install',
      'composer require x/y', 'echo hi > out.txt', 'cat $(ls)', './deploy.sh', 'FOO=1 make', 'ls | xargs rm',
    ]) {
      expect([cmd, similarPatterns(cmd)]).toEqual([cmd, null]);
    }
  });
});
