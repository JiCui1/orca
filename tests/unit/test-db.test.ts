import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectTestDatabase, detectWorktreeTestDatabase, usesDevDatabase } from '../../src/verification/test-db.ts';
import { tempDir } from '../helpers.ts';

function laravelRepo(files: Record<string, string>): string {
  const dir = tempDir();
  writeFileSync(join(dir, 'artisan'), '');
  for (const [f, c] of Object.entries(files)) writeFileSync(join(dir, f), c);
  return dir;
}

describe('detectTestDatabase', () => {
  it('uses phpunit.xml over .env', () => {
    const dir = laravelRepo({
      '.env': 'DB_CONNECTION=mysql\nDB_DATABASE=app\n',
      'phpunit.xml': '<phpunit><php><env name="DB_DATABASE" value="app_test"/><!-- <env name="DB_DATABASE" value="nope"/> --></php></phpunit>',
    });
    const r = detectTestDatabase(dir);
    expect(r.testDatabase).toBe('app_test');
    expect(r.devDatabase).toBe('app');
    expect(r.source).toBe('phpunit.xml');
    expect(usesDevDatabase(r)).toBe(false);
    expect(r.watchFiles).toContain('phpunit.xml');
  });

  it('flags tests that would hit the dev database', () => {
    const dir = laravelRepo({ '.env': 'DB_DATABASE=app\n', 'phpunit.xml': '<phpunit></phpunit>' });
    const r = detectTestDatabase(dir);
    expect(usesDevDatabase(r)).toBe(true);
    expect(r.warnings.join()).toMatch(/SAME database/);
  });

  it('uses .env.testing and copies it into worktrees', () => {
    const dir = laravelRepo({ '.env': 'DB_DATABASE=app\n', '.env.testing': 'DB_DATABASE="app_testing"\n' });
    const r = detectTestDatabase(dir);
    expect(r.testDatabase).toBe('app_testing');
    expect(r.copyFiles).toEqual(['.env.testing']);
  });

  it('lets orca verification.env override everything', () => {
    const dir = laravelRepo({ '.env': 'DB_DATABASE=app\n' });
    expect(detectTestDatabase(dir, { DB_DATABASE: 'orca_test' }).testDatabase).toBe('orca_test');
  });
});

describe('detectWorktreeTestDatabase', () => {
  it('falls back to the main checkout for gitignored files like .env', () => {
    const repo = laravelRepo({ '.env': 'DB_DATABASE=app_dev\n' });
    const wt = laravelRepo({});
    const r = detectWorktreeTestDatabase(repo, wt);
    expect(r.testDatabase).toBe('app_dev');
    expect(usesDevDatabase(r)).toBe(true);

    writeFileSync(join(wt, '.env.testing'), 'DB_DATABASE=app_testing\n');
    const ok = detectWorktreeTestDatabase(repo, wt);
    expect(ok.testDatabase).toBe('app_testing');
    expect(ok.devDatabase).toBe('app_dev');
    expect(usesDevDatabase(ok)).toBe(false);
  });
});
