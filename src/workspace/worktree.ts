// Git worktree management. Each task gets <workspace_root>/<project>/T<id>
// on its branch (named in the repo's convention at creation, see
// workspace/branches.ts; orca/T<id> for older tasks), created from the base branch.
//
// Rules: never touch the developer's main checkout beyond `git worktree`
// bookkeeping (except tasks that use it on purpose: main-checkout.ts); reuse an existing worktree only if it is exactly ours;
// never delete a worktree with uncommitted changes unless forced.

import { constants, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { ProjectConfig } from '../config/project-config.ts';
import { pinWorktreeNode } from './node-version.ts';
import { branchExists, git, gitTry, isGitRepo, isMainWorktree, resolveBaseRef, statusPorcelain } from './git.ts';

export interface Workspace {
  path: string;
  branch: string;
  baseCommit: string;
  /** True if an existing matching worktree was reused (e.g. after a crash). */
  reused: boolean;
}

export function workspacePathFor(workspaceRoot: string, project: string, taskId: number): string {
  return resolve(workspaceRoot, project, `T${taskId}`);
}

export function branchFor(taskId: number): string {
  return `orca/T${taskId}`;
}

/**
 * The branch a task works on: the one it already has, else the name the
 * human chose (hotfix/x), else orca/T<id>.
 */
export function workBranchFor(task: { id: number; branchName: string | null; pushBranch: string | null }): string {
  return task.branchName ?? task.pushBranch ?? branchFor(task.id);
}

/** True for branches orca named itself (safe to delete once pushed); a human-named branch is kept. */
export const isOrcaBranch = (branch: string): boolean => branch.startsWith('orca/');

/**
 * Validates that the repository and base branch exist and returns the commit
 * new tasks start from (see resolveBaseRef). Throws with a clear message.
 */
export function validateRepository(cfg: ProjectConfig): string {
  if (!existsSync(cfg.repository)) throw new Error(`repository not found: ${cfg.repository}`);
  if (!isGitRepo(cfg.repository)) throw new Error(`not a git repository: ${cfg.repository}`);
  const base = resolveBaseRef(cfg.repository, cfg.base_branch, cfg.remote);
  if (!base) throw new Error(`base branch "${cfg.base_branch}" not found in ${cfg.repository} (locally or as ${cfg.remote}/${cfg.base_branch})`);
  return base.sha;
}

/** Lists worktrees as { path -> branch } using porcelain output. */
export function listWorktrees(repo: string): Map<string, string | null> {
  const out = git(repo, ['worktree', 'list', '--porcelain']);
  const map = new Map<string, string | null>();
  let path: string | null = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      path = line.slice('worktree '.length);
      map.set(path, null);
    } else if (line.startsWith('branch ') && path) {
      map.set(path, line.slice('branch refs/heads/'.length));
    }
  }
  return map;
}

/**
 * Creates the task worktree, or reuses it if a previous attempt already
 * created exactly this worktree on exactly this branch. Anything else at
 * that path is an error for the human to resolve.
 *
 * `startPoints` are commits to build on (a task's dependencies). The branch
 * starts at the first one and merges the rest; empty means the base branch.
 * `baseCommit` is HEAD after that, so the task's diff is only its own work.
 */
export function ensureWorktree(
  cfg: ProjectConfig,
  workspaceRoot: string,
  taskId: number,
  startPoints: readonly string[] = [],
  branch = branchFor(taskId),
): Workspace {
  const path = workspacePathFor(workspaceRoot, cfg.name, taskId);
  const repo = cfg.repository;
  const baseSha = validateRepository(cfg);
  git(repo, ['worktree', 'prune']);

  const existing = listWorktrees(repo);
  const realPath = existsSync(path) ? gitTry(path, ['rev-parse', '--show-toplevel']) : null;
  const registered = existing.get(path) ?? (realPath ? existing.get(realPath) : undefined);
  if (registered !== undefined) {
    if (registered !== branch) {
      throw new Error(`worktree ${path} exists on branch ${registered ?? '(detached)'}, expected ${branch}`);
    }
    pinNode(cfg, path); // e.g. a retry after node_version changed
    return { path, branch, baseCommit: git(path, ['rev-parse', 'HEAD']), reused: true };
  }
  if (existsSync(path)) {
    throw new Error(`${path} exists but is not an orca worktree; move or delete it manually`);
  }

  mkdirSync(dirname(path), { recursive: true });
  if (branchExists(repo, branch)) {
    // Branch survived a removed worktree: reattach instead of resetting it.
    git(repo, ['worktree', 'add', path, branch]);
  } else {
    git(repo, ['worktree', 'add', '-b', branch, path, startPoints[0] ?? baseSha]);
    if (startPoints.length > 1) mergeStartPoints(cfg, path, branch, taskId, startPoints.slice(1));
  }
  copyConfiguredFiles(cfg, path);
  pinNode(cfg, path);
  return { path, branch, baseCommit: git(path, ['rev-parse', 'HEAD']), reused: false };
}

/** A fresh checkout orca made (e.g. for before/after test runs) gets the same files and Node as a task worktree. */
export function prepareCheckout(cfg: ProjectConfig, path: string): void {
  copyConfiguredFiles(cfg, path);
  pinNode(cfg, path);
}

/** Best effort: a missing vp must not stop the task (orca's own commands still get VP_NODE_VERSION). */
function pinNode(cfg: ProjectConfig, path: string): void {
  try {
    pinWorktreeNode(cfg, path);
  } catch {
    // ignore: shells you open there use the project's own Node
  }
}

/** Merges extra dependency commits; on conflict removes the new worktree and branch. */
function mergeStartPoints(cfg: ProjectConfig, path: string, branch: string, taskId: number, commits: readonly string[]): void {
  try {
    git(path, ['merge', '--no-ff', '--no-edit', '-m', `orca: combine dependencies of T${taskId}`, ...commits]);
  } catch (err) {
    gitTry(path, ['merge', '--abort']);
    git(cfg.repository, ['worktree', 'remove', '--force', path]);
    git(cfg.repository, ['branch', '-D', branch]);
    throw new Error(`dependencies of T${taskId} conflict with each other; merge them first`, { cause: err });
  }
}

/** Copies files like .env.testing from the main checkout (never overwrites). */
function copyTarget(cfg: ProjectConfig, worktree: string, rel: string): { from: string; to: string } {
  const from = join(cfg.repository, rel);
  const to = join(worktree, rel);
  if (!resolve(to).startsWith(worktree + '/')) throw new Error(`copy_files entry escapes worktree: ${rel}`);
  return { from, to };
}

/** Copies the plain files of copy_files (e.g. .env). Directories: see directoryCopies. */
function copyConfiguredFiles(cfg: ProjectConfig, worktree: string): void {
  for (const rel of cfg.workspace.copy_files) {
    const { from, to } = copyTarget(cfg, worktree, rel);
    if (existsSync(from) && !statSync(from).isDirectory() && !existsSync(to)) {
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to, constants.COPYFILE_FICLONE);
    }
  }
}

/**
 * Directories in copy_files (e.g. vendor, node_modules) still missing from
 * the worktree. They are cloned from the main checkout (copy-on-write on
 * APFS, so fast and nearly free) by the scheduler, asynchronously; see
 * cloneDirectory in scheduler/dispatch.ts. A real copy, not a symlink: PHP
 * resolves symlinks in __DIR__, so a symlinked vendor/ would autoload the
 * main checkout's code instead of the task's.
 *
 * Only gitignored directories are allowed, so the copy never shows up as a
 * change the agent made (or gets committed).
 */
export function directoryCopies(cfg: ProjectConfig, worktree: string): { rel: string; from: string; to: string }[] {
  const out: { rel: string; from: string; to: string }[] = [];
  for (const rel of cfg.workspace.copy_files) {
    const { from, to } = copyTarget(cfg, worktree, rel);
    if (!existsSync(from) || !statSync(from).isDirectory() || existsSync(to)) continue;
    // Trailing slash: the directory doesn't exist here yet, and dir-only patterns (node_modules/) need it.
    if (gitTry(worktree, ['check-ignore', '-q', '--no-index', `${rel.replace(/\/+$/, '')}/`]) === null) {
      throw new Error(`copy_files: ${rel} is a directory git does not ignore here; add it to .gitignore or remove it from copy_files`);
    }
    out.push({ rel, from, to });
  }
  return out;
}

export function hasUncommittedChanges(path: string): boolean {
  return statusPorcelain(path) !== '';
}

/**
 * Removes a task worktree. Refuses if it has uncommitted changes unless
 * force is set. Deletes the orca/T<id> branch only when deleteBranch is set.
 */
export function removeWorktree(
  cfg: ProjectConfig,
  path: string,
  branch: string,
  opts: { force?: boolean; deleteBranch?: boolean } = {},
): void {
  if (existsSync(path)) {
    // Hard stop: a task in the main checkout is released, never removed.
    if (resolve(path) === resolve(cfg.repository) || isMainWorktree(path)) throw new Error(`refusing to remove ${path}: it is a main checkout`);
    if (!opts.force && hasUncommittedChanges(path)) {
      throw new Error(`${path} has uncommitted changes; use --force to delete them`);
    }
    git(cfg.repository, ['worktree', 'remove', ...(opts.force ? ['--force'] : []), path]);
  }
  git(cfg.repository, ['worktree', 'prune']);
  if (opts.deleteBranch && branchExists(cfg.repository, branch)) {
    git(cfg.repository, ['branch', '-D', branch]);
  }
}
