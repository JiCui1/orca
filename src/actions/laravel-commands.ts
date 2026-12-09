// Verification commands for a Laravel app, split by what a change touches
// (docs/verification.md, "frontend changes"): the PHP suite for backend
// files, a Vite build for frontend files. A frontend-only task then skips
// the PHP suite (and its database) and still gets something that runs it.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { commandToString, commandWhen, loadProjectConfig, type VerificationCommand, verificationFingerprint, writeProjectConfig } from '../config/project-config.ts';
import { recordEvent } from '../db/events.ts';
import { setVerifyConfirmation } from '../db/projects.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { FRONTEND_TOOL } from '../verification/ui-coverage.ts';
import { loadProject } from './projects.ts';

export const BACKEND_PATHS = ['**/*.php', 'routes/**', 'config/**', 'database/**', 'tests/**', 'composer.json', 'composer.lock', 'phpunit.xml', 'phpunit.xml.dist', '.env.testing'];
export const FRONTEND_BUILD_PATHS = ['resources/js/**', 'resources/css/**', 'resources/sass/**', 'resources/scss/**', '**/*.vue', '**/*.jsx', '**/*.tsx', '**/*.ts', 'vite.config.*', 'tailwind.config.*', 'postcss.config.*', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];

/** The package manager the repository uses. */
function packageManager(repo: string): string {
  if (existsSync(join(repo, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(repo, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(repo, 'bun.lockb')) || existsSync(join(repo, 'bun.lock'))) return 'bun';
  return 'npm';
}

/** The repository's frontend build script ("build" in package.json running vite / mix / webpack), or null. */
export function frontendBuild(repo: string): string | null {
  try {
    const scripts = (JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
    return scripts.build && /\b(vite|mix|webpack|encore)\b/.test(scripts.build) ? `${packageManager(repo)} run build` : null;
  } catch {
    return null;
  }
}

/** `php artisan test` for backend changes, plus the frontend build for frontend changes when there is one. */
export function laravelCommands(repo: string, test: string | VerificationCommand = 'php artisan test'): VerificationCommand[] {
  const php: VerificationCommand = typeof test === 'string' ? { run: test, when: BACKEND_PATHS } : 'run' in test ? { run: test.run, when: BACKEND_PATHS } : { ...test, when: BACKEND_PATHS };
  const build = frontendBuild(repo);
  return build ? [php, { run: build, when: FRONTEND_BUILD_PATHS }] : [php];
}

const PHP_SUITE = /\b(artisan test|phpunit|pest)\b/;

/**
 * `orca project split-tests`: an existing Laravel project's PHP suite gets
 * `when` (backend files only) and the frontend build is added for frontend
 * files. Other commands stay as they are. A confirmed test setup stays
 * confirmed (the change only narrows when the suite runs and adds a build).
 */
export function splitLaravelTests(ctx: OrcaContext, name: string, opts: { dryRun?: boolean } = {}): { before: string[]; after: string[]; changed: boolean } {
  const { row, cfg } = loadProject(ctx, name);
  const before = cfg.verification.commands.map(commandToString);
  const fmt = (cs: readonly VerificationCommand[]) => cs.map((c) => `${commandToString(c)}${commandWhen(c) ? '  (when: ' + commandWhen(c)!.slice(0, 3).join(', ') + ', ...)' : ''}`);
  if (!existsSync(join(cfg.repository, 'artisan'))) return { before, after: before, changed: false };
  const i = cfg.verification.commands.findIndex((c) => PHP_SUITE.test(commandToString(c)) && !commandWhen(c));
  if (i === -1) return { before: fmt(cfg.verification.commands), after: fmt(cfg.verification.commands), changed: false };
  const [php, build] = laravelCommands(cfg.repository, cfg.verification.commands[i]!);
  const hasBuild = cfg.verification.commands.some((c) => FRONTEND_TOOL.test(commandToString(c)));
  const next = [...cfg.verification.commands.slice(0, i), php!, ...cfg.verification.commands.slice(i + 1), ...(build && !hasBuild ? [build] : [])];
  if (opts.dryRun) return { before: fmt(cfg.verification.commands), after: fmt(next), changed: true };
  const wasConfirmed = row.verifyConfirmedFingerprint !== null && row.verifyConfirmedFingerprint === verificationFingerprint(cfg);
  const saved = loadProjectConfig(row.configPath);
  saved.verification.commands = next;
  writeProjectConfig(row.configPath, saved);
  if (wasConfirmed) setVerifyConfirmation(ctx.db, row.id, verificationFingerprint(saved));
  recordEvent(ctx.db, 'project.tests_split', { payload: { name: cfg.name, commands: next.map(commandToString) } });
  return { before: fmt(cfg.verification.commands), after: fmt(next), changed: true };
}
