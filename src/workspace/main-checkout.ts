// Working directly in the developer's main checkout instead of a worktree.
//
// When the main checkout is "free" (see mainCheckoutUnavailable) a task
// can use it: no worktree, no copying vendor/node_modules, and the local
// site (e.g. Valet/Herd serving the repo folder) shows the task's changes.
// The task switches the checkout to its own branch orca/T<id>; when it is
// done the checkout goes back to the base branch.
//
// Safety rules (the checkout is the human's):
//   - claim only when it is clean, on the base branch at the commit a
//     worktree would start from, with no merge/rebase in progress
//   - never discard anything: leftover changes are stashed (and saved as
//     final.patch by the caller), never reset or deleted
//   - if the human switched the checkout to another branch, leave it alone
//   - never remove the folder: removeWorktree refuses the main worktree

import { existsSync } from 'node:fs';
import type { ProjectConfig } from '../config/project-config.ts';
import { branchExists, git, gitTry, statusPorcelain } from './git.ts';
import { branchFor, type Workspace } from './worktree.ts';

/** Current branch of a checkout, or null when HEAD is detached. */
export function currentBranch(path: string): string | null {
  return gitTry(path, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
}

const IN_PROGRESS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];

/**
 * Why a task can't use the main checkout right now, or null if it can.
 * `baseSha` is the commit a new task would start from (validateRepository).
 */
export function mainCheckoutUnavailable(cfg: ProjectConfig, baseSha: string): string | null {
  const repo = cfg.repository;
  const branch = currentBranch(repo);
  if (branch !== cfg.base_branch) return branch ? `it is on ${branch}, not ${cfg.base_branch}` : 'its HEAD is detached';
  if (gitTry(repo, ['rev-parse', 'HEAD']) !== baseSha) return `${cfg.base_branch} there is not at ${baseSha.slice(0, 8)} (behind ${cfg.remote}/${cfg.base_branch}?)`;
  return checkoutBusy(repo);
}

/** Why the checkout can't be switched to another branch safely right now, or null. */
export function checkoutBusy(repo: string): string | null {
  if (!currentBranch(repo)) return 'its HEAD is detached';
  for (const f of IN_PROGRESS) {
    const p = gitTry(repo, ['rev-parse', '--path-format=absolute', '--git-path', f]);
    if (p && existsSync(p)) return 'a merge, rebase or similar is in progress';
  }
  if (statusPorcelain(repo) !== '') return 'it has uncommitted changes (commit or stash them first)';
  return null;
}

/** Switches the main checkout to the task's branch (created at HEAD, or reused). */
export function claimMainCheckout(cfg: ProjectConfig, taskId: number, branch = branchFor(taskId)): Workspace {
  const repo = cfg.repository;
  git(repo, ['checkout', '--quiet', ...(branchExists(repo, branch) ? [] : ['-b']), branch]);
  return { path: repo, branch, baseCommit: git(repo, ['rev-parse', 'HEAD']), reused: false };
}

/** Throws if the human switched the main checkout away from the task's branch. */
export function assertOnTaskBranch(cfg: ProjectConfig, branch: string): void {
  const now = currentBranch(cfg.repository);
  if (now !== branch) {
    throw new Error(
      `the main checkout ${cfg.repository} is on ${now ?? 'a detached HEAD'}, not this task's branch ${branch}; switch back with: git -C ${cfg.repository} checkout ${branch}`,
    );
  }
}

export interface MainCheckoutRelease {
  /** True if the checkout was switched back to the home branch. */
  restored: boolean;
  /** Sha of the stash holding leftover changes, if there were any. */
  stash: string | null;
}

/**
 * Gives the main checkout back: stashes leftover changes (never discards
 * them) and switches to `home`. Does nothing if the checkout is no longer
 * on the task's branch (the human moved it; their state wins).
 */
export function releaseMainCheckout(cfg: ProjectConfig, branch: string, home: string, taskId: number): MainCheckoutRelease {
  const repo = cfg.repository;
  if (currentBranch(repo) !== branch) return { restored: false, stash: null };
  let stash: string | null = null;
  if (statusPorcelain(repo) !== '') {
    git(repo, ['stash', 'push', '--include-untracked', '-m', `orca T${taskId}: leftover changes on ${branch}`]);
    stash = git(repo, ['rev-parse', 'stash@{0}']);
  }
  git(repo, ['checkout', '--quiet', home]);
  return { restored: true, stash };
}
