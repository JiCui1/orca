// The task's scratch folder (workspace/scratch.ts) and what may happen in it
// without you (policy/command-review.ts, policy/command-policy.ts).

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_ALLOW, DEFAULT_DENY, matchesPattern } from '../../src/policy/command-policy.ts';
import { alwaysYours } from '../../src/policy/command-review.ts';
import { prepareScratch } from '../../src/workspace/scratch.ts';

describe('scratch folder', () => {
  it('lives in the task folder, git ignores it (once), a fresh run empties it', () => {
    const ws = mkdtempSync(join(tmpdir(), 'orca-scratch-'));
    execFileSync('git', ['init', '-q', ws]);
    const dir = prepareScratch(ws, true);
    expect(dir).toBe(join(ws, '.orca-tmp'));
    writeFileSync(join(dir, 'shot.png'), 'x');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' })).toBe('');
    prepareScratch(ws, false);
    expect(existsSync(join(dir, 'shot.png'))).toBe(true); // a resumed run keeps it
    prepareScratch(ws, true);
    expect(existsSync(join(dir, 'shot.png'))).toBe(false);
    expect(readFileSync(join(ws, '.git/info/exclude'), 'utf8').match(/\/\.orca-tmp\//g)).toHaveLength(1);
  });

  it('deleting inside it is the agent\'s business; anything reaching out of it is still yours', () => {
    const ws = '/w/T42';
    expect(alwaysYours('rm -rf .orca-tmp/steel; mkdir -p .orca-tmp/steel; scripts/check.sh', [ws])).toBeNull();
    expect(alwaysYours('rm -rf .orca-tmp', [ws])).toBeNull();
    expect(alwaysYours('rm -rf .orca-tmp/../src', [ws])).toBe('deletes recursively');
    expect(alwaysYours('rm -rf .orca-tmp src', [ws])).toBe('deletes recursively');
    expect(alwaysYours('rm -rf /tmp/x', [ws])).not.toBeNull();
  });
});

describe('git stash', () => {
  const denied = (c: string) => DEFAULT_DENY.some((p) => matchesPattern(c, p));
  it('list and show only read: allowed; everything that changes the stash: denied', () => {
    for (const c of ['git stash list', 'git stash show -p']) {
      expect(denied(c)).toBe(false);
      expect(DEFAULT_ALLOW.some((p) => matchesPattern(c, p))).toBe(true);
      expect(alwaysYours(c)).toBeNull();
    }
    for (const c of ['git stash', 'git stash -u', 'git stash push -m x', 'git stash pop', 'git stash apply', 'git stash drop', 'git stash clear']) expect(denied(c)).toBe(true);
    expect(alwaysYours('cd x; git stash push -m y')).toBe('changes git state');
  });
});
