// Before an agent starts and before tests run: make sure the project's tests
// use a test database (verification/test-db-setup.ts). Orca's own fix keeps
// your test confirmation (it only ever moves tests onto a test database);
// what it changed is recorded as an event and shown as a notification.

import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadProjectConfig, type ProjectConfig, verificationFingerprint, writeProjectConfig } from '../config/project-config.ts';
import { recordEvent } from '../db/events.ts';
import { getProject, setVerifyConfirmation } from '../db/projects.ts';
import type { Task } from '../domain/types.ts';
import { workspaceEnv } from '../runners/env.ts';
import { readDotenv } from '../verification/test-db.ts';
import { type DbClient, ensureTestDatabase, isTestDatabase, laravelTestDatabase, type PhpRun } from '../verification/test-db-setup.ts';
import { projectEnv } from '../workspace/node-version.ts';
import type { OrcaContext } from './context.ts';

export interface TestDbOptions {
  client?: DbClient;
  php?: PhpRun;
}

/**
 * Prepares the test database, then asks Laravel which database tests will
 * really use. Updates `cfg` in place when verification.env changed.
 * unsafe: Laravel itself says tests would hit a non-test database.
 */
export function prepareTestDb(ctx: OrcaContext, task: Task, cfg: ProjectConfig, workspace: string, opts: TestDbOptions = {}): { ok: true; database: string | null } | { ok: false; detail: string; unsafe: boolean } {
  const row = getProject(ctx.db, task.projectId);
  // Fingerprints and writes use the config as saved (cfg may carry the task's own base branch).
  const before = verificationFingerprint(loadProjectConfig(row.configPath));
  try {
    const r = ensureTestDatabase(cfg, { client: opts.client });
    if (r.status === 'skipped') return { ok: true, database: null };
    if (r.changes.length) {
      if (r.verificationEnv) {
        cfg.verification.env = r.verificationEnv;
        const saved = loadProjectConfig(row.configPath);
        saved.verification.env = r.verificationEnv;
        writeProjectConfig(row.configPath, saved);
      }
      // A task worktree got its .env.testing copied from the checkout before orca fixed it.
      const envTesting = join(cfg.repository, '.env.testing');
      if (workspace !== cfg.repository && existsSync(envTesting) && existsSync(workspace)) copyFileSync(envTesting, join(workspace, '.env.testing'));
      if (row.verifyConfirmedFingerprint && row.verifyConfirmedFingerprint === before) setVerifyConfirmation(ctx.db, row.id, verificationFingerprint(loadProjectConfig(row.configPath)));
      recordEvent(ctx.db, 'testdb.prepared', { taskId: task.id, payload: { database: r.database, changes: r.changes } });
      ctx.notify(`orca: ${cfg.name} tests now use ${r.database}`, r.changes.join('; '));
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    recordEvent(ctx.db, 'testdb.failed', { taskId: task.id, payload: { detail } });
    return { ok: false, detail: `test database: ${detail}`, unsafe: false };
  }

  // The files say it's safe; now ask Laravel (config/database.php, cached config, DB_URL, shell variables).
  const dir = existsSync(join(workspace, 'vendor')) ? workspace : cfg.repository;
  try {
    const real = laravelTestDatabase(dir, workspaceEnv(projectEnv(cfg)), opts.php);
    const dev = readDotenv(join(cfg.repository, '.env')).DB_DATABASE ?? null;
    if (!isTestDatabase(real.database, real.driver, dev)) {
      const detail = `test database: Laravel says tests would use "${real.database}" (connection ${real.connection})${real.database === dev ? ', your development database' : ', not a test database'}; refusing to run tests (cached config? php artisan config:clear)`;
      recordEvent(ctx.db, 'testdb.unsafe', { taskId: task.id, payload: { database: real.database, connection: real.connection } });
      return { ok: false, detail, unsafe: true };
    }
    recordEvent(ctx.db, 'testdb.confirmed', { taskId: task.id, payload: { database: real.database, connection: real.connection } });
    return { ok: true, database: real.database };
  } catch (err) {
    const detail = `test database: ${err instanceof Error ? err.message : String(err)}; refusing to run tests until it can be checked`;
    recordEvent(ctx.db, 'testdb.failed', { taskId: task.id, payload: { detail } });
    return { ok: false, detail, unsafe: false };
  }
}
