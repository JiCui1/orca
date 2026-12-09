import { describe, expect, it } from 'vitest';
import { bashRules, isDenied, matchesPattern, openCodePermission } from '../../src/policy/command-policy.ts';

describe('command policy', () => {
  const rules = bashRules({ projectAllow: ['composer dump-autoload'], projectDeny: ['npm publish*'], approvedRules: ['npm ci'] });

  it('matches wildcard patterns exactly', () => {
    expect(matchesPattern('git push origin main', 'git push*')).toBe(true);
    expect(matchesPattern('git status', 'git status')).toBe(true);
    expect(matchesPattern('git statusx', 'git status')).toBe(false);
    expect(matchesPattern('ls -la (x)', 'ls *')).toBe(true);
  });

  it('denies git writes, sudo and destructive db commands', () => {
    for (const cmd of ['git commit -m x', 'git push', 'sudo rm x', 'php artisan migrate:fresh', 'npm publish']) {
      expect(isDenied(cmd, rules)).toBe(true);
    }
    expect(isDenied('php artisan test', rules)).toBe(false);
  });

  it('builds an OpenCode config: ask by default, allow list, deny list last', () => {
    const perm = openCodePermission(rules) as { bash: Record<string, string>; edit: string; external_directory: string };
    const keys = Object.keys(perm.bash);
    expect(keys[0]).toBe('*');
    expect(perm.bash['*']).toBe('ask');
    expect(perm.bash['npm ci']).toBe('allow');
    expect(perm.bash['composer dump-autoload']).toBe('allow');
    expect(perm.bash['git push*']).toBe('deny');
    expect(keys.indexOf('git push*')).toBeGreaterThan(keys.indexOf('ls *'));
    expect(perm.edit).toBe('allow');
    expect(perm.external_directory).toBe('deny');
  });
});
