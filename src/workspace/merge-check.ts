// Read-only conflict checks between task worktrees, using `git merge-tree`
// (git >= 2.38). Nothing here touches a checkout, an index or a ref: the
// only side effect is unreferenced objects in the object store, which git
// garbage-collects.

import { spawnSync } from 'node:child_process';
import { git, GitError, gitTry, workingTreeHash } from './git.ts';

export const SNAPSHOT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'orca',
  GIT_AUTHOR_EMAIL: 'orca@localhost',
  GIT_COMMITTER_NAME: 'orca',
  GIT_COMMITTER_EMAIL: 'orca@localhost',
};

/**
 * A commit object holding the worktree's current contents on top of `base`
 * (not on any branch). Returns null if the worktree has no changes.
 */
export function snapshotCommit(worktree: string, base: string): string | null {
  const tree = workingTreeHash(worktree);
  if (tree === git(worktree, ['rev-parse', `${base}^{tree}`])) return null;
  return git(worktree, ['commit-tree', tree, '-p', base, '-m', 'orca conflict-check snapshot'], SNAPSHOT_ENV);
}

/** Files changed between two commits. */
export function changedFiles(repo: string, from: string, to: string): string[] {
  return git(repo, ['diff', '--name-only', '--no-renames', from, to]).split('\n').filter(Boolean);
}

/** True if `ancestor` is reachable from `commit`. */
export function isAncestor(repo: string, ancestor: string, commit: string): boolean {
  return gitTry(repo, ['merge-base', '--is-ancestor', ancestor, commit]) !== null;
}

/**
 * Files that would conflict if `a` and `b` were merged; empty if they merge
 * cleanly.
 */
export function mergeConflicts(repo: string, a: string, b: string): string[] {
  const r = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', a, b], { cwd: repo, encoding: 'utf8' });
  if (r.status === 0) return [];
  // Exit 1 = conflicts; stdout is "<tree>\n<file>\n<file>...". Anything else is an error.
  if (r.status !== 1) throw new GitError(`git merge-tree failed: ${(r.stderr || r.error?.message || '').trim()}`);
  return [...new Set(r.stdout.split('\n').slice(1).map((l) => l.trim()).filter(Boolean))];
}
