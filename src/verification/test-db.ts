// Detects which database a project's tests will use, so the human can
// confirm it before orca ever runs tests. Focused on Laravel (phpunit.xml,
// .env.testing, .env); other stacks just get their watch files listed.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TestDbReport {
  /** Files that influence the test environment and exist in the repo. */
  watchFiles: string[];
  /** Files to copy into worktrees because they are usually gitignored. */
  copyFiles: string[];
  devDatabase: string | null;
  testDatabase: string | null;
  testConnection: string | null;
  /** Where testDatabase came from (later sources override earlier ones). */
  source: string | null;
  warnings: string[];
}

const CANDIDATE_WATCH = ['phpunit.xml', 'phpunit.xml.dist', '.env.testing', 'tests/Pest.php', 'tests/TestCase.php'];

/** Reads KEY=value from a dotenv file (no interpolation). */
export function readDotenv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m?.[1]) out[m[1]] = (m[2] ?? '').replace(/^["']|["']$/g, '');
  }
  return out;
}

/** Reads <env name="X" value="Y"/> and <server .../> entries from phpunit.xml. */
export function readPhpunitEnv(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  const xml = readFileSync(path, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const re = /<(?:env|server)\s+([^>]*?)\/?>/g;
  for (const m of xml.matchAll(re)) {
    const attrs = m[1] ?? '';
    const name = /name="([^"]*)"/.exec(attrs)?.[1];
    const value = /value="([^"]*)"/.exec(attrs)?.[1];
    if (name && value !== undefined) out[name] = value;
  }
  return out;
}

export function detectTestDatabase(repo: string, overrideEnv: Record<string, string> = {}): TestDbReport {
  const report: TestDbReport = {
    watchFiles: CANDIDATE_WATCH.filter((f) => existsSync(join(repo, f))),
    copyFiles: existsSync(join(repo, '.env.testing')) ? ['.env.testing'] : [],
    devDatabase: null,
    testDatabase: null,
    testConnection: null,
    source: null,
    warnings: [],
  };
  const dotenv = readDotenv(join(repo, '.env'));
  report.devDatabase = dotenv.DB_DATABASE ?? null;

  // Laravel precedence (simplified): .env < .env.testing < phpunit.xml < process env.
  const layers: [string, Record<string, string>][] = [
    ['.env', dotenv],
    ['.env.testing', readDotenv(join(repo, '.env.testing'))],
    ['phpunit.xml.dist', readPhpunitEnv(join(repo, 'phpunit.xml.dist'))],
    ['phpunit.xml', readPhpunitEnv(join(repo, 'phpunit.xml'))],
    ['orca verification.env', overrideEnv],
  ];
  for (const [source, vars] of layers) {
    if (vars.DB_DATABASE !== undefined) {
      report.testDatabase = vars.DB_DATABASE;
      report.source = source;
    }
    if (vars.DB_CONNECTION !== undefined) report.testConnection = vars.DB_CONNECTION;
  }

  const isLaravel = existsSync(join(repo, 'artisan'));
  if (isLaravel && report.testDatabase === null) {
    report.warnings.push('Could not find DB_DATABASE for tests. Tests may use the database from .env.');
  }
  if (isLaravel && report.testDatabase && report.testDatabase === report.devDatabase && report.testConnection !== 'sqlite') {
    report.warnings.push(
      `Tests resolve to the SAME database as development (${report.testDatabase}). RefreshDatabase would wipe it.`,
    );
  }
  return report;
}

/**
 * Test DB for a task worktree. Gitignored files like .env usually exist only
 * in the main checkout, so anything the worktree doesn't define falls back
 * to the main checkout (where the human's dev .env lives).
 */
export function detectWorktreeTestDatabase(repo: string, worktree: string, overrideEnv: Record<string, string> = {}): TestDbReport {
  const wt = detectTestDatabase(worktree, overrideEnv);
  const main = detectTestDatabase(repo, overrideEnv);
  const devDatabase = wt.devDatabase ?? main.devDatabase;
  if (wt.testDatabase === null) return { ...main, watchFiles: wt.watchFiles, devDatabase };
  const report = { ...wt, devDatabase, warnings: [...wt.warnings] };
  if (!wt.devDatabase && usesDevDatabase(report)) {
    report.warnings.push(`Tests resolve to the SAME database as development (${report.testDatabase}). RefreshDatabase would wipe it.`);
  }
  return report;
}

/** True if the report shows tests would hit the development database. */
export function usesDevDatabase(r: TestDbReport): boolean {
  return r.testDatabase !== null && r.testDatabase === r.devDatabase && r.testConnection !== 'sqlite';
}
