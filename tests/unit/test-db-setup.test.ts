// Test database guard (verification/test-db-setup.ts): tests must hit a
// database whose name contains "test"; orca points them there and creates it,
// never touching .env or tracked files, and marks every line it changes.

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureTestDatabase, isTestDatabase, laravelTestDatabase, type DbClient, type PhpRun } from '../../src/verification/test-db-setup.ts';

const PHPUNIT = (extra = '') => `<phpunit><php>\n<env name="APP_ENV" value="testing"/>\n${extra}</php></phpunit>\n`;

function laravel(files: Record<string, string>) {
  const repo = mkdtempSync(join(tmpdir(), 'orca-testdb-'));
  writeFileSync(join(repo, 'artisan'), '');
  for (const [f, c] of Object.entries(files)) writeFileSync(join(repo, f), c);
  const calls: { cmd: string; args: string[]; env: Record<string, string> }[] = [];
  const client: DbClient = (cmd, args, env) => (calls.push({ cmd, args, env }), null);
  const cfg = { repository: repo, name: 'shop', verification: { env: {} as Record<string, string> } } as Parameters<typeof ensureTestDatabase>[0];
  return { repo, calls, client, cfg, read: (f: string) => readFileSync(join(repo, f), 'utf8') };
}

const ENV = 'APP_ENV=local\nDB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=shop\nDB_USERNAME=root\nDB_PASSWORD=secret\n';

describe('test database guard', () => {
  it('no .env.testing: creates one from a copy of .env with the test database, leaves .env alone, creates the database', () => {
    const p = laravel({ '.env': ENV, 'phpunit.xml': PHPUNIT() });
    const r = ensureTestDatabase(p.cfg, { client: p.client, today: '2026-11-27' });
    expect(r).toMatchObject({ status: 'fixed', database: 'shop_test' });
    expect(p.read('.env')).toBe(ENV);
    const t = p.read('.env.testing');
    expect(t).toContain('# Created by orca on 2026-11-27 from a copy of .env');
    expect(t).toContain('# DB_DATABASE=shop   # orca: replaced below on 2026-11-27');
    expect(t).toContain('# orca: DB_DATABASE changed (was shop, the development database)\nDB_DATABASE=shop_test');
    expect(t).toContain('DB_PASSWORD=secret'); // nothing removed
    expect(p.calls).toEqual([{ cmd: 'mysql', args: ['--protocol=TCP', '-h', '127.0.0.1', '-P', '3306', '-u', 'root', '-e', 'CREATE DATABASE IF NOT EXISTS `shop_test`'], env: { MYSQL_PWD: 'secret' } }]);
    expect(ensureTestDatabase(p.cfg, { client: p.client }).status).toBe('ok'); // safe now: no more edits
  });

  it('a .env.testing pointing at the dev database: old line commented out, new values added and marked, missing connection keys copied', () => {
    const p = laravel({ '.env': ENV, '.env.testing': 'APP_KEY=x\nDB_DATABASE=shop\n', 'phpunit.xml': PHPUNIT() });
    ensureTestDatabase(p.cfg, { client: p.client, today: '2026-11-27' });
    const t = p.read('.env.testing');
    expect(t.startsWith('APP_KEY=x\n# DB_DATABASE=shop   # orca: replaced below')).toBe(true);
    expect(t).toContain('# orca: DB_HOST added, copied from .env\nDB_HOST=127.0.0.1');
    expect(t).toContain('DB_DATABASE=shop_test');
  });

  it('phpunit.xml sets a non-test database: orca sets it in verification.env (tracked files untouched); force="true" is refused', () => {
    const p = laravel({ '.env': ENV, 'phpunit.xml': PHPUNIT('<env name="DB_DATABASE" value="shop_dev"/>\n') });
    const r = ensureTestDatabase(p.cfg, { client: p.client });
    expect(r.verificationEnv).toEqual({ DB_DATABASE: 'shop_test' });
    expect(p.read('phpunit.xml')).toContain('shop_dev');

    const f = laravel({ '.env': ENV, 'phpunit.xml': PHPUNIT('<env name="DB_DATABASE" value="shop" force="true"/>\n') });
    expect(() => ensureTestDatabase(f.cfg, { client: f.client })).toThrow('force="true"');
  });

  it('already a test database: only makes sure it exists', () => {
    const p = laravel({ '.env': ENV, 'phpunit.xml': PHPUNIT('<env name="DB_DATABASE" value="shop_testing_v1"/>\n') });
    expect(ensureTestDatabase(p.cfg, { client: p.client })).toEqual({ status: 'ok', database: 'shop_testing_v1', changes: [] });
    expect(p.calls[0]!.args.at(-1)).toBe('CREATE DATABASE IF NOT EXISTS `shop_testing_v1`');
  });

  it("can't create it: a clear error, so tests don't run", () => {
    const p = laravel({ '.env': ENV, 'phpunit.xml': PHPUNIT() });
    expect(() => ensureTestDatabase(p.cfg, { client: () => 'Access denied' })).toThrow('could not create test database shop_test (Access denied)');
  });

  it('not Laravel: skipped; names: "test" required, in-memory SQLite fine, the dev database never', () => {
    const repo = mkdtempSync(join(tmpdir(), 'orca-testdb-'));
    expect(ensureTestDatabase({ repository: repo, name: 'x', verification: { env: {} } } as Parameters<typeof ensureTestDatabase>[0]).status).toBe('skipped');
    expect(isTestDatabase('shop_test', 'mysql', 'shop')).toBe(true);
    expect(isTestDatabase('shop', 'mysql', 'shop')).toBe(false);
    expect(isTestDatabase('testing', 'mysql', 'testing')).toBe(false);
    expect(isTestDatabase(':memory:', 'sqlite', null)).toBe(true);
  });

  it('asks Laravel with the environment tests get: phpunit <env> only where unset, unless force="true"', () => {
    const p = laravel({ 'phpunit.xml': PHPUNIT('<env name="DB_DATABASE" value="from_phpunit"/>\n<env name="DB_HOST" value="forced" force="true"/>\n') });
    let seen: NodeJS.ProcessEnv = {};
    const php: PhpRun = (args, _cwd, env) => ((seen = env), { ok: true, out: `ORCA_DB=${JSON.stringify(['mysql', 'mysql', env.DB_DATABASE])}` });
    expect(laravelTestDatabase(p.repo, { DB_DATABASE: 'from_orca', DB_HOST: 'mine' }, php)).toEqual({ connection: 'mysql', driver: 'mysql', database: 'from_orca' });
    expect([seen.DB_HOST, seen.APP_ENV]).toEqual(['forced', 'testing']);
    expect(laravelTestDatabase(p.repo, {}, php).database).toBe('from_phpunit');
  });
});
