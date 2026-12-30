// Project registration and test-setup confirmation.

import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  loadProjectConfig,
  type ProjectConfig,
  ProjectConfigSchema,
  projectConfigPath,
  verificationFingerprint,
  type VerificationCommand,
  writeProjectConfig,
} from '../config/project-config.ts';
import { expandHome } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { getProjectByName, getRemovedProjectByName, insertProject, listProjects, restoreProject, setVerifyConfirmation } from '../db/projects.ts';
import type { ProjectRow } from '../domain/types.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { detectTestDatabase, type TestDbReport } from '../verification/test-db.ts';
import { gitTry, resolveBaseRef, revParse } from '../workspace/git.ts';
import { validateRepository } from '../workspace/worktree.ts';

export interface AddProjectOptions {
  name?: string;
  base?: string;
  verify?: VerificationCommand[];
  agent?: 'opencode' | 'claude' | 'fake';
  mode?: 'auto' | 'manual';
  aliases?: string[];
}


/**
 * The branch tasks start from (edit base_branch in the project YAML to change it):
 * `develop` if it exists (git-flow: features branch off develop), else the
 * remote's default branch (origin/HEAD), else main / master.
 */
/**
 * Gitignored things a worktree needs to run, copied from the main checkout:
 * .env.testing (from detection), .env for Laravel apps, and dependency
 * directories (vendor, node_modules), which are cloned copy-on-write.
 */
export function suggestCopyFiles(repository: string, detected: string[]): string[] {
  const out = [...detected];
  // public/build: Vite's built assets. Laravel pages (and feature tests that
  // render them) fail with "Vite manifest not found" without it.
  const candidates = [...(existsSync(join(repository, 'artisan')) ? ['.env'] : []), 'vendor', 'node_modules', 'public/build'];
  for (const rel of candidates) {
    if (out.includes(rel) || !existsSync(join(repository, rel))) continue;
    const probe = statSync(join(repository, rel)).isDirectory() ? `${rel}/` : rel;
    if (gitTry(repository, ['check-ignore', '-q', probe]) !== null) out.push(rel);
  }
  return out;
}

export function defaultBranch(repository: string, remote = 'origin'): string {
  const exists = (b: string) => resolveBaseRef(repository, b, remote) !== null;
  if (exists('develop')) return 'develop';
  const remoteHead = gitTry(repository, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`]);
  if (remoteHead) return remoteHead.slice(remote.length + 1);
  if (!revParse(repository, 'HEAD')) throw new Error(`${repository} has no commits yet`);
  return ['main', 'master'].find(exists) ?? 'main';
}

export function addProject(
  ctx: OrcaContext,
  repoPath: string,
  opts: AddProjectOptions = {},
): { row: ProjectRow; cfg: ProjectConfig; report: TestDbReport } {
  const repository = resolve(expandHome(repoPath));
  const name = opts.name ?? basename(repository).toLowerCase().replace(/[^a-z0-9._-]/g, '-');
  const taken = nameTaken(ctx, name);
  if (taken) throw new Error(`project "${name}" already exists${taken !== name ? ` (alias of ${taken})` : ''}`);
  for (const a of opts.aliases ?? []) {
    const owner = nameTaken(ctx, a);
    if (owner || a.toLowerCase() === name.toLowerCase()) throw new Error(`alias "${a}" is already used${owner ? ` by project ${owner}` : ''}`);
  }
  const base = opts.base ?? defaultBranch(repository);

  const report = detectTestDatabase(repository);
  // auto by default: tests run on their own, without a per-task OK. Before
  // anything runs them, orca makes sure they use a test database (a name
  // containing "test", created if missing; scheduler/test-db-step.ts), so
  // RefreshDatabase can never wipe your development database.
  const mode = opts.mode ?? 'auto';
  const cfg = ProjectConfigSchema.parse({
    name,
    repository,
    base_branch: base,
    default_agent: opts.agent ?? 'claude',
    aliases: opts.aliases ?? [],
    verification: { mode, commands: opts.verify ?? [], watch_files: report.watchFiles },
    workspace: { copy_files: suggestCopyFiles(repository, report.copyFiles) },
  });
  validateRepository(cfg);

  mkdirSync(ctx.paths.projectsDir, { recursive: true });
  const path = projectConfigPath(ctx.paths, name);
  if (existsSync(path)) throw new Error(`${path} already exists; remove it or pick another --name`);
  writeProjectConfig(path, cfg);
  // Removed earlier with task history (archived): adding it again brings that history back.
  const removed = getRemovedProjectByName(ctx.db, name);
  const row = removed ? restoreProject(ctx.db, removed.id, path) : insertProject(ctx.db, name, path);
  recordEvent(ctx.db, 'project.added', { payload: { name, repository, ...(removed ? { restored: true } : {}) } });
  if (mode === 'auto' && cfg.verification.commands.length) {
    // Confirmed as added; a later change to the test setup (phpunit.xml, .env.testing, commands) asks again.
    const fp = verificationFingerprint(cfg);
    setVerifyConfirmation(ctx.db, row.id, fp);
    row.verifyConfirmedFingerprint = fp;
    recordEvent(ctx.db, 'project.tests_confirmed', { payload: { name, fingerprint: fp, onAdd: true } });
  }
  return { row, cfg, report };
}

/** Finds a project by name or alias, case-insensitively. */
export function loadProject(ctx: OrcaContext, nameOrAlias: string): { row: ProjectRow; cfg: ProjectConfig } {
  const exact = getProjectByName(ctx.db, nameOrAlias);
  if (exact) return { row: exact, cfg: loadProjectConfig(exact.configPath) };
  const wanted = nameOrAlias.toLowerCase();
  for (const row of listProjects(ctx.db)) {
    const cfg = loadProjectConfig(row.configPath);
    if (cfg.name.toLowerCase() === wanted || cfg.aliases.some((a) => a.toLowerCase() === wanted)) return { row, cfg };
  }
  throw new Error(`unknown project "${nameOrAlias}" (see: orca project list)`);
}

/** The project that already uses this name or alias, if any. */
function nameTaken(ctx: OrcaContext, nameOrAlias: string, except?: number): string | null {
  try {
    const { row } = loadProject(ctx, nameOrAlias);
    return row.id === except ? null : row.name;
  } catch {
    return null;
  }
}

/** Replaces a project's aliases (and optionally its description) in its YAML. */
export function setProjectAliases(ctx: OrcaContext, name: string, aliases: string[], description?: string): ProjectConfig {
  const { row, cfg } = loadProject(ctx, name);
  const unique = [...new Set(aliases.map((a) => a.trim()).filter(Boolean))];
  for (const a of unique) {
    const owner = nameTaken(ctx, a, row.id);
    if (owner) throw new Error(`"${a}" is already used by project ${owner}`);
  }
  const next = ProjectConfigSchema.parse({ ...cfg, aliases: unique, description: description ?? cfg.description });
  writeProjectConfig(row.configPath, next);
  recordEvent(ctx.db, 'project.aliases', { payload: { name: row.name, aliases: unique } });
  return next;
}

/** What the human is asked to confirm before orca runs a project's tests. */
export function testSetupReport(ctx: OrcaContext, name: string): { cfg: ProjectConfig; report: TestDbReport } {
  const { cfg } = loadProject(ctx, name);
  return { cfg, report: detectTestDatabase(cfg.repository, cfg.verification.env) };
}

/** Records the human's confirmation of the current verification setup. */
export function confirmTests(ctx: OrcaContext, name: string, by: 'you' | 'orca' = 'you'): string {
  const { row, cfg } = loadProject(ctx, name);
  if (cfg.verification.mode === 'manual') {
    throw new Error(
      `${name} uses verification.mode: manual, so tests only run per task (orca verify T<id>). ` +
        `Once its tests use a separate test database, set mode: auto in ${row.configPath} and confirm again.`,
    );
  }
  // Tests resolving to the development database don't stop the confirmation: before they ever
  // run, orca points them at a test database (scheduler/test-db-step.ts), and preflight refuses otherwise.
  const report = detectTestDatabase(cfg.repository, cfg.verification.env);
  const fp = verificationFingerprint(cfg);
  setVerifyConfirmation(ctx.db, row.id, fp, by);
  recordEvent(ctx.db, 'project.tests_confirmed', { payload: { name, fingerprint: fp, testDatabase: report.testDatabase, by } });
  return fp;
}
