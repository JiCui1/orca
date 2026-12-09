// The test database step before agents and tests run (scheduler/test-db-step.ts).

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadProject } from '../../src/actions/projects.ts';
import { verificationFingerprint } from '../../src/config/project-config.ts';
import { listEvents } from '../../src/db/events.ts';
import { getProject } from '../../src/db/projects.ts';
import { prepareTestDb } from '../../src/scheduler/test-db-step.ts';
import type { DbClient, PhpRun } from '../../src/verification/test-db-setup.ts';
import { fakeTask, makeEnv, sh } from '../helpers.ts';

const ok: DbClient = () => null;
/** A php that answers the probe with the database the environment it got points to (what Laravel would do). */
const php: PhpRun = (_args, _cwd, env) => ({ ok: true, out: `booting\nORCA_DB=${JSON.stringify(['mysql', 'mysql', env.DB_DATABASE ?? null])}\n` });

describe('test database step', () => {
  it("moves a phpunit.xml dev database into verification.env, keeps your confirmation, and says what it did", () => {
    const env = makeEnv();
    writeFileSync(join(env.repo, 'artisan'), '');
    writeFileSync(join(env.repo, 'phpunit.xml'), '<phpunit><php><env name="APP_ENV" value="testing"/><env name="DB_DATABASE" value="shop"/></php></phpunit>\n');
    writeFileSync(join(env.repo, '.env'), 'DB_CONNECTION=mysql\nDB_DATABASE=shop\n');
    sh(env.repo, 'git', ['add', 'artisan', 'phpunit.xml']);
    sh(env.repo, 'git', ['commit', '-qm', 'laravel']);
    const { row, cfg } = loadProject(env.ctx, 'demo');
    const t = fakeTask(env, []);
    expect(prepareTestDb(env.ctx, t, cfg, env.repo, { client: ok, php })).toEqual({ ok: true, database: 'shop_test' }); // Laravel confirms it
    const after = loadProject(env.ctx, 'demo');
    expect(after.cfg.verification.env).toEqual({ DB_DATABASE: 'shop_test' });
    expect(cfg.verification.env).toEqual({ DB_DATABASE: 'shop_test' }); // the caller's config too (agent env)
    expect(getProject(env.ctx.db, row.id).verifyConfirmedFingerprint).toBe(verificationFingerprint(after.cfg));
    expect(listEvents(env.ctx.db, t.id).find((e) => e.type === 'testdb.prepared')?.payload).toMatchObject({ database: 'shop_test' });
    expect(readFileSync(join(env.repo, 'phpunit.xml'), 'utf8')).toContain('value="shop"'); // tracked file untouched
  });

  it("when it can't make tests safe, the task is told why (and tests won't run)", () => {
    const env = makeEnv();
    writeFileSync(join(env.repo, 'artisan'), '');
    writeFileSync(join(env.repo, '.env'), 'DB_CONNECTION=mysql\nDB_DATABASE=shop\n');
    writeFileSync(join(env.repo, 'phpunit.xml'), '<phpunit><php><env name="APP_ENV" value="testing"/></php></phpunit>\n');
    const { cfg } = loadProject(env.ctx, 'demo');
    const r = prepareTestDb(env.ctx, fakeTask(env, []), cfg, env.repo, { client: () => 'mysql not found', php });
    expect(r).toEqual({ ok: false, unsafe: false, detail: 'test database: could not create test database shop_test (mysql not found); create it yourself, then try again' });
  });

  it('the files look safe but Laravel says otherwise (e.g. cached config): unsafe, refused', () => {
    const env = makeEnv();
    writeFileSync(join(env.repo, 'artisan'), '');
    writeFileSync(join(env.repo, '.env'), 'DB_CONNECTION=mysql\nDB_DATABASE=shop\n');
    writeFileSync(join(env.repo, 'phpunit.xml'), '<phpunit><php><env name="APP_ENV" value="testing"/><env name="DB_DATABASE" value="shop_testing"/></php></phpunit>\n');
    const { cfg } = loadProject(env.ctx, 'demo');
    const cached: PhpRun = () => ({ ok: true, out: `ORCA_DB=${JSON.stringify(['mysql', 'mysql', 'shop'])}` });
    const r = prepareTestDb(env.ctx, fakeTask(env, []), cfg, env.repo, { client: ok, php: cached });
    expect(r).toMatchObject({ ok: false, unsafe: true });
    expect(r.ok ? '' : r.detail).toContain('Laravel says tests would use "shop" (connection mysql), your development database');
    const broken: PhpRun = () => ({ ok: false, out: 'PHP Fatal error: Class not found' });
    expect(prepareTestDb(env.ctx, fakeTask(env, []), cfg, env.repo, { client: ok, php: broken })).toMatchObject({ ok: false, unsafe: false, detail: expect.stringContaining("couldn't ask Laravel") });
  });
});
