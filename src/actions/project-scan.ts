// `orca project scan <dir>`: registers every git repository directly inside
// a folder (e.g. ~/Desktop/work), so the coordinator knows about them.
// Verification commands are suggested from the stack. Nothing runs until
// you confirm them (auto mode: `orca project confirm-tests`; manual mode:
// `orca verify` per task).

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expandHome } from '../config/paths.ts';
import { commandToString, loadProjectConfig, type ProjectConfig, type VerificationCommand } from '../config/project-config.ts';
import { listProjects } from '../db/projects.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { gitTry } from '../workspace/git.ts';
import { laravelCommands } from './laravel-commands.ts';
import { addProject, loadProject, setProjectAliases } from './projects.ts';

/** Test commands that match the repository's stack (may be empty). */
export function suggestVerifyCommands(repo: string): VerificationCommand[] {
  if (existsSync(join(repo, 'artisan'))) return laravelCommands(repo);
  // A Makefile test target is the project's own answer to "how do I run the tests".
  const makefile = ['GNUmakefile', 'makefile', 'Makefile'].map((f) => join(repo, f)).find((f) => existsSync(f));
  if (makefile && /^test\s*:(?!=)/m.test(readFileSync(makefile, 'utf8'))) return ['make test'];
  const cmds: string[] = [];
  const pkgPath = join(repo, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const test = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }).scripts?.test;
      if (test && !/no test specified/.test(test)) {
        const pm = existsSync(join(repo, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(repo, 'yarn.lock')) ? 'yarn' : 'npm';
        cmds.push(`${pm} test`);
      }
    } catch {
      // unreadable package.json: suggest nothing
    }
  }
  if (existsSync(join(repo, 'go.mod'))) cmds.push('go test ./...');
  if (existsSync(join(repo, 'Cargo.toml'))) cmds.push('cargo test');
  return cmds;
}

export interface ScanResult {
  added: { name: string; repository: string; base: string; mode: string; verify: string[] }[];
  skipped: { path: string; reason: string }[];
}

/** True if `dir` is the top level of a git repository (not just inside one). */
function isRepoRoot(dir: string): boolean {
  const top = gitTry(dir, ['rev-parse', '--show-toplevel']);
  return top !== null && realpathSync(top) === realpathSync(dir);
}

export function scanProjects(ctx: OrcaContext, dirs: string[], opts: { dryRun?: boolean } = {}): ScanResult {
  const result: ScanResult = { added: [], skipped: [] };
  const known = new Set(
    listProjects(ctx.db).flatMap((p) => {
      try {
        return [realpathSync(loadProjectConfig(p.configPath).repository)];
      } catch {
        return []; // folder or config gone: can't be one of these
      }
    }),
  );
  for (const dir of dirs) {
    const root = resolve(expandHome(dir));
    const children = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.'));
    for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(root, entry.name);
      if (!isRepoRoot(path)) {
        result.skipped.push({ path, reason: 'not a git repository' });
        continue;
      }
      if (known.has(realpathSync(path))) {
        result.skipped.push({ path, reason: 'already registered' });
        continue;
      }
      const commands = suggestVerifyCommands(path);
      const verify = commands.map(commandToString);
      if (opts.dryRun) {
        result.added.push({ name: entry.name.toLowerCase(), repository: path, base: '?', mode: '?', verify });
        continue;
      }
      try {
        const { cfg } = addProject(ctx, path, { verify: commands });
        known.add(realpathSync(path));
        result.added.push({ name: cfg.name, repository: cfg.repository, base: cfg.base_branch, mode: cfg.verification.mode, verify });
      } catch (err) {
        result.skipped.push({ path, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }
  return result;
}

export interface ChatProjectOptions {
  name?: string;
  aliases?: string[];
  description?: string;
  agent?: 'opencode' | 'claude';
}

/**
 * `orca_add_project` (the coordinator, when the human asks in `orca chat`).
 * Registers like `orca project scan` does for one repository: the top folder
 * of a git repository only, verification in manual mode (nothing runs until
 * the human chooses `orca verify` per task, or confirm-tests in auto mode),
 * and test commands suggested from the stack, never chosen by the chat agent.
 */
export function addProjectFromChat(ctx: OrcaContext, path: string, opts: ChatProjectOptions = {}): { cfg: ProjectConfig; configPath: string; verify: string[] } {
  const repo = resolve(expandHome(path));
  if (!existsSync(repo)) throw new Error(`folder not found: ${repo}`);
  if (!isRepoRoot(repo)) throw new Error(`${repo} is not the top folder of a git repository`);
  const here = realpathSync(repo);
  // A registered project whose folder or config is gone can't be this one: skip it instead of failing the add.
  const known = listProjects(ctx.db).find((p) => {
    try {
      return realpathSync(loadProjectConfig(p.configPath).repository) === here;
    } catch {
      return false;
    }
  });
  if (known) throw new Error(`${repo} is already registered as project ${known.name}`);
  const commands = suggestVerifyCommands(repo);
  const verify = commands.map(commandToString);
  const { row } = addProject(ctx, repo, { name: opts.name, aliases: opts.aliases, agent: opts.agent, verify: commands, mode: 'auto' });
  const cfg = opts.description ? setProjectAliases(ctx, row.name, opts.aliases ?? [], opts.description) : loadProject(ctx, row.name).cfg;
  return { cfg, configPath: row.configPath, verify };
}
