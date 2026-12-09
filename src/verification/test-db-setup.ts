// Makes sure a Laravel project's tests use a test database before anything
// runs them (docs/verification.md, "test database"): the database tests
// resolve to must have "test" in its name (or be in-memory SQLite) and must
// not be the development database. If not, orca points the tests at
// <dev db>_test, creates that database if it doesn't exist, and checks again.
//
// How it points them there, without touching tracked files or your .env:
//   tests read .env / .env.testing  -> .env.testing gets the new values; a
//     replaced line is commented out, never deleted, and every line orca adds
//     or changes is marked with an "# orca:" comment. No .env.testing yet:
//     one is created from a copy of .env (your .env is left as it is).
//   phpunit.xml sets DB_DATABASE      -> orca can't edit a tracked file, so it
//     sets DB_DATABASE in the project's verification.env (orca's own config),
//     which tests and agents get as an environment variable; that wins over
//     phpunit.xml's <env> unless it says force="true" (then orca refuses).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { ProjectConfig } from '../config/project-config.ts';
import { detectTestDatabase, readDotenv, readPhpunitEnv } from './test-db.ts';

export interface TestDbSetup {
  /** skipped: not a Laravel project with a database. */
  status: 'ok' | 'fixed' | 'skipped';
  database: string | null;
  /** What orca changed or created, for the event log and the human. */
  changes: string[];
  /** Set when DB_DATABASE moved into verification.env: the caller saves the project config. */
  verificationEnv?: Record<string, string>;
}

/** Runs a database client; injectable for tests. Returns null on success, else the error text. */
export type DbClient = (cmd: string, args: string[], env: Record<string, string>) => string | null;

const realClient: DbClient = (cmd, args, env) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } });
  if (r.error) return (r.error as NodeJS.ErrnoException).code === 'ENOENT' ? `${cmd} not found` : r.error.message;
  return r.status === 0 ? null : (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(0, 300);
};

const DB_KEYS = ['DB_CONNECTION', 'DB_HOST', 'DB_PORT', 'DB_SOCKET', 'DB_USERNAME', 'DB_PASSWORD'] as const;

/** A name tests may use: contains "test", isn't the dev database; in-memory SQLite always is. */
export function isTestDatabase(name: string | null, connection: string | null, devDatabase: string | null): boolean {
  if (!name) return false;
  if ((connection ?? '').toLowerCase() === 'sqlite' && name === ':memory:') return true;
  return /test/i.test(name) && name !== devDatabase;
}

/** True if phpunit.xml forces DB_DATABASE (force="true"), which no environment variable can override. */
function phpunitForces(repo: string): boolean {
  for (const f of ['phpunit.xml', 'phpunit.xml.dist']) {
    const p = join(repo, f);
    if (existsSync(p) && /<env\s+[^>]*name="DB_DATABASE"[^>]*force="true"/.test(readFileSync(p, 'utf8'))) return true;
  }
  return false;
}

/** Creates the database if it doesn't exist (MySQL / MariaDB / PostgreSQL / SQLite file). */
function createDatabase(repo: string, vars: Record<string, string>, name: string, client: DbClient): string | null {
  const conn = (vars.DB_CONNECTION ?? 'mysql').toLowerCase();
  if (conn === 'sqlite') {
    if (name === ':memory:') return null;
    const path = isAbsolute(name) ? name : join(repo, name);
    if (!existsSync(path)) writeFileSync(path, '');
    return `created SQLite file ${path}`;
  }
  if (!/^[A-Za-z0-9_$-]+$/.test(name)) throw new Error(`test database name "${name}" has characters orca won't put in SQL; create it yourself`);
  const host = vars.DB_HOST || '127.0.0.1';
  if (conn === 'mysql' || conn === 'mariadb') {
    const target = vars.DB_SOCKET ? ['-S', vars.DB_SOCKET] : [...(host === 'localhost' ? [] : ['--protocol=TCP']), '-h', host, '-P', vars.DB_PORT || '3306'];
    const err = client('mysql', [...target, '-u', vars.DB_USERNAME || 'root', '-e', `CREATE DATABASE IF NOT EXISTS \`${name}\``], { MYSQL_PWD: vars.DB_PASSWORD ?? '' });
    if (err) throw new Error(`could not create test database ${name} (${err}); create it yourself, then try again`);
    return null;
  }
  if (conn === 'pgsql') {
    const base = ['-h', host, '-p', vars.DB_PORT || '5432', '-U', vars.DB_USERNAME || 'postgres'];
    const env = { PGPASSWORD: vars.DB_PASSWORD ?? '' };
    const probe = spawnSync('psql', [...base, '-d', 'postgres', '-tAc', `SELECT 1 FROM pg_database WHERE datname = '${name}'`], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30_000 });
    if (probe.status === 0 && probe.stdout.trim() === '1') return null;
    const err = client('createdb', [...base, name], env);
    if (err && !/already exists/.test(err)) throw new Error(`could not create test database ${name} (${err}); create it yourself, then try again`);
    return `created PostgreSQL database ${name}`;
  }
  return null; // sqlsrv and others: not handled, the name check still applies
}

/** Writes DB values into .env.testing: replaced lines are commented out, added lines marked. */
function writeEnvTesting(repo: string, set: Record<string, { value: string; why: string }>, today: string): string[] {
  const path = join(repo, '.env.testing');
  const created = !existsSync(path);
  const original = created ? (existsSync(join(repo, '.env')) ? readFileSync(join(repo, '.env'), 'utf8') : '') : readFileSync(path, 'utf8');
  const lines = original.replace(/\n+$/, '').split('\n');
  const out: string[] = created ? [`# Created by orca on ${today} from a copy of .env, so tests use a test database. Your .env is unchanged.`, ...lines] : lines;
  for (const key of Object.keys(set)) {
    for (let i = 0; i < out.length; i++) {
      if (new RegExp(`^\\s*${key}\\s*=`).test(out[i]!)) out[i] = `# ${out[i]}   # orca: replaced below on ${today} (tests must use a test database)`;
    }
  }
  out.push('', `# orca ${today}: tests must use a test database (name containing "test"); the lines below were added by orca.`);
  for (const [key, { value, why }] of Object.entries(set)) out.push(`# orca: ${why}`, `${key}=${/[\s#"']/.test(value) ? JSON.stringify(value) : value}`);
  writeFileSync(path, `${out.join('\n')}\n`);
  return [`${created ? 'created' : 'updated'} ${path}: ${Object.keys(set).join(', ')}`];
}

/**
 * Makes `repo`'s tests use a test database, creating it when missing.
 * Throws with what to do when orca can't make it safe.
 */
export function ensureTestDatabase(cfg: Pick<ProjectConfig, 'repository' | 'name' | 'verification'>, opts: { client?: DbClient; today?: string } = {}): TestDbSetup {
  const repo = cfg.repository;
  if (!existsSync(join(repo, 'artisan'))) return { status: 'skipped', database: null, changes: [] };
  const client = opts.client ?? realClient;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const report = detectTestDatabase(repo, cfg.verification.env);
  const dotenv = readDotenv(join(repo, '.env'));
  const testing = existsSync(join(repo, '.env.testing')) ? readDotenv(join(repo, '.env.testing')) : null;
  const phpunit = { ...readPhpunitEnv(join(repo, 'phpunit.xml.dist')), ...readPhpunitEnv(join(repo, 'phpunit.xml')) };
  // The connection settings tests end up with (simplified Laravel precedence).
  const vars: Record<string, string> = { ...dotenv, ...(testing ?? {}), ...phpunit, ...cfg.verification.env };
  const changes: string[] = [];

  if (isTestDatabase(report.testDatabase, report.testConnection, report.devDatabase)) {
    const made = createDatabase(repo, vars, report.testDatabase!, client);
    return { status: made ? 'fixed' : 'ok', database: report.testDatabase, changes: made ? [made] : [] };
  }

  const sqlite = (vars.DB_CONNECTION ?? '').toLowerCase() === 'sqlite';
  const target = sqlite ? ':memory:' : `${(report.devDatabase || cfg.name).replace(/[^A-Za-z0-9_]+/g, '_')}_test`;
  const was = report.testDatabase ? `was ${report.testDatabase}${report.testDatabase === report.devDatabase ? ', the development database' : ''}` : 'none was set';
  let verificationEnv: Record<string, string> | undefined;
  const viaPhpunit = report.source === 'phpunit.xml' || report.source === 'phpunit.xml.dist' || report.source === 'orca verification.env';
  // .env.testing only applies when the tests run with APP_ENV=testing (phpunit.xml normally sets it).
  const loadsEnvTesting = (phpunit.APP_ENV ?? cfg.verification.env.APP_ENV) === 'testing';
  if (viaPhpunit || !loadsEnvTesting) {
    if (phpunitForces(repo)) throw new Error(`phpunit.xml forces DB_DATABASE (force="true") to ${report.testDatabase}, a non-test database; change it to a test database yourself`);
    verificationEnv = { ...cfg.verification.env, DB_DATABASE: target };
    changes.push(`set DB_DATABASE=${target} in ${cfg.name}'s verification.env (${was}); tests and agents get it as an environment variable`);
  } else {
    const set: Record<string, { value: string; why: string }> = { DB_DATABASE: { value: target, why: `DB_DATABASE changed (${was})` } };
    // A .env.testing replaces .env for tests, so connection settings it lacks are copied from .env.
    for (const k of DB_KEYS) if (dotenv[k] !== undefined && testing?.[k] === undefined && testing !== null) set[k] = { value: dotenv[k], why: `${k} added, copied from .env` };
    changes.push(...writeEnvTesting(repo, set, today));
  }
  const after = detectTestDatabase(repo, verificationEnv ?? cfg.verification.env);
  if (!isTestDatabase(after.testDatabase, after.testConnection, after.devDatabase)) {
    throw new Error(`tests still resolve to ${after.testDatabase ?? 'no database'} after orca's change; point them at a test database yourself`);
  }
  const made = createDatabase(repo, { ...vars, ...(verificationEnv ?? {}) }, target, client);
  if (made) changes.push(made);
  else if (!sqlite) changes.push(`made sure database ${target} exists`);
  return { status: 'fixed', database: target, changes, verificationEnv };
}

/**
 * Which database a Laravel project's tests resolve to, read from the files
 * only (for orca chat; nothing runs): safe, or what orca will switch them to
 * before they run. Null for projects that aren't Laravel.
 */
export function testDatabaseStatus(cfg: Pick<ProjectConfig, 'repository' | 'name' | 'verification'>): { database: string | null; from: string | null; safe: boolean; orcaWillUse: string | null } | null {
  if (!existsSync(join(cfg.repository, 'artisan'))) return null;
  const r = detectTestDatabase(cfg.repository, cfg.verification.env);
  const safe = isTestDatabase(r.testDatabase, r.testConnection, r.devDatabase);
  const sqlite = (r.testConnection ?? '').toLowerCase() === 'sqlite';
  const target = sqlite ? ':memory:' : `${(r.devDatabase || cfg.name).replace(/[^A-Za-z0-9_]+/g, '_')}_test`;
  return { database: r.testDatabase, from: r.source, safe, orcaWillUse: safe ? null : target };
}

/** Runs `php` (injectable for tests). */
export type PhpRun = (args: string[], cwd: string, env: NodeJS.ProcessEnv) => { ok: boolean; out: string };

const realPhp: PhpRun = (args, cwd, env) => {
  const r = spawnSync('php', args, { cwd, env, encoding: 'utf8', timeout: 60_000 });
  if (r.error) return { ok: false, out: (r.error as NodeJS.ErrnoException).code === 'ENOENT' ? 'php not found' : r.error.message };
  return { ok: r.status === 0, out: `${r.stdout}\n${r.stderr}` };
};

// Boots the app the way a test does (env files, config/database.php, cached
// config, DB_URL, shell variables) and prints the default connection's database.
const PROBE = [
  'require "vendor/autoload.php";',
  '$app = require "bootstrap/app.php";',
  '$app->make(Illuminate\\Contracts\\Console\\Kernel::class)->bootstrap();',
  '$c = config("database.default");',
  'echo "\\nORCA_DB=" . json_encode([$c, config("database.connections.$c.driver"), config("database.connections.$c.database")]) . "\\n";',
].join(' ');

/** phpunit.xml <env> values, and which of them are force="true". */
function phpunitEnvWithForce(repo: string): { values: Record<string, string>; forced: Set<string> } {
  const values: Record<string, string> = {};
  const forced = new Set<string>();
  for (const f of ['phpunit.xml.dist', 'phpunit.xml']) {
    const p = join(repo, f);
    if (!existsSync(p)) continue;
    const xml = readFileSync(p, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    for (const m of xml.matchAll(/<env\s+([^>]*?)\/?>/g)) {
      const name = /name="([^"]*)"/.exec(m[1]!)?.[1];
      const value = /value="([^"]*)"/.exec(m[1]!)?.[1];
      if (!name || value === undefined) continue;
      values[name] = value;
      if (/force="true"/.test(m[1]!)) forced.add(name);
    }
  }
  return { values, forced };
}

/**
 * Asks Laravel which database the tests will really connect to, in `dir`
 * with the environment orca runs tests with (`baseEnv`) plus phpunit.xml's
 * <env> values (which apply only where the environment doesn't set them,
 * unless force="true"). Throws when it can't tell.
 */
export function laravelTestDatabase(dir: string, baseEnv: NodeJS.ProcessEnv, run: PhpRun = realPhp): { connection: string; driver: string; database: string } {
  const { values, forced } = phpunitEnvWithForce(dir);
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const [k, v] of Object.entries(values)) if (forced.has(k) || env[k] === undefined) env[k] = v;
  env.APP_ENV ??= 'testing';
  const r = run(['-r', PROBE], dir, env);
  const line = r.out.split('\n').find((l) => l.startsWith('ORCA_DB='));
  if (!r.ok || !line) throw new Error(`couldn't ask Laravel which database the tests use (${r.out.trim().split('\n').slice(-1)[0]?.slice(0, 200) || 'no answer'})`);
  const [connection, driver, database] = JSON.parse(line.slice('ORCA_DB='.length)) as [string, string, string | null];
  return { connection, driver, database: database ?? '' };
}
