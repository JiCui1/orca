// Workspace cleanup: removing task worktrees (and orca/T<id> branches)
// without losing work. Before a worktree with changes is removed, its full
// diff against the task's base is saved as logs/T<id>/final.patch, so even
// discarded work can be recovered with `git apply`.
//
// Used by the human (`orca clean`, `orca task delete`) and by the
// scheduler's janitor (scheduler/janitor.ts) for finished tasks.

import { releaseSitesFrom } from './preview.ts';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadProjectConfig } from '../config/project-config.ts';
import { getProjectByName } from '../db/projects.ts';
import { taskLogDir } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { getTask, updateTask } from '../db/tasks.ts';
import { FINISHED } from '../domain/task-states.ts';
import type { Task } from '../domain/types.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { branchExists, git, gitTry, isMainWorktree, workingTreeHash } from '../workspace/git.ts';
import { currentBranch, releaseMainCheckout } from '../workspace/main-checkout.ts';
import { hasUncommittedChanges, isOrcaBranch, removeWorktree, workBranchFor } from '../workspace/worktree.ts';
import { cancelTask } from './tasks.ts';

export function cleanupBlockers(ctx: OrcaContext, id: number): { uncommitted: boolean; unpushed: boolean } {
  const task = getTask(ctx.db, id);
  const ws = task.workspacePath;
  return {
    uncommitted: ws !== null && existsSync(ws) && hasUncommittedChanges(ws),
    unpushed: task.commitSha !== null && task.pushedRef === null,
  };
}

/** Saves everything the task changed (commits + uncommitted + new files) as a patch. Null if nothing changed. */
export function archivePatch(ctx: OrcaContext, task: Task): string | null {
  const ws = task.workspacePath;
  if (!ws || !existsSync(ws) || !task.baseCommit) return null;
  const diff = git(ws, ['diff', '--binary', task.baseCommit, workingTreeHash(ws)]);
  if (!diff) return null;
  const path = join(taskLogDir(ctx.paths, task.id), 'final.patch');
  mkdirSync(taskLogDir(ctx.paths, task.id), { recursive: true });
  writeFileSync(path, `${diff}\n`);
  return path;
}

/** True if the task's branch has commits that never reached a remote. */
function hasUnpushedCommits(task: Task, repo: string, branch: string): boolean {
  if (task.pushedRef || !task.baseCommit || !branchExists(repo, branch)) return false;
  return gitTry(repo, ['rev-parse', `refs/heads/${branch}`]) !== task.baseCommit;
}

export interface Released {
  patch: string | null;
  branchDeleted: boolean;
  /** Main-checkout tasks: sha of the stash holding leftover changes. */
  stash?: string | null;
}

/**
 * Removes a finished task's worktree after saving its changes as a patch.
 * Deletes the orca/T<id> branch when nothing on it would be lost (pushed,
 * or no commits of its own), or when `deleteBranch` is set.
 */
export function releaseWorkspace(ctx: OrcaContext, id: number, reason: string, opts: { deleteBranch?: boolean } = {}): Released {
  const task = getTask(ctx.db, id);
  if (!FINISHED.includes(task.status)) throw new Error(`T${id} is ${task.status}; only finished tasks can be cleaned up`);
  const { cfg } = projectForTask(ctx, task);
  // Your local site may be serving this worktree: point it back at your checkout first.
  if (task.workspacePath) releaseSitesFrom(ctx, task.workspacePath, cfg.repository, id);
  const branch = workBranchFor(task);
  const patch = archivePatch(ctx, task);
  // A branch orca named (orca/T<id>, or one in the repo's convention) goes once nothing would be lost; a branch you named stays unless you ask.
  // Never the base branch (personal projects work on it directly).
  const ours = !task.onBase && branch !== cfg.base_branch && (isOrcaBranch(branch) || (task.branchAuto === 1 && branch === task.pushBranch));
  const deleteBranch = opts.deleteBranch || (ours && !hasUnpushedCommits(task, cfg.repository, branch));
  let stash: string | null = null;
  let branchDeleted = deleteBranch;
  if (task.workspacePath && task.homeBranch) {
    // Main checkout: give it back (switch to the home branch, stash leftovers); never remove it.
    stash = releaseMainCheckout(cfg, branch, task.homeBranch, id).stash;
    branchDeleted = deleteBranch && currentBranch(cfg.repository) !== branch;
    if (branchDeleted && branchExists(cfg.repository, branch)) git(cfg.repository, ['branch', '-D', branch]);
  } else if (task.workspacePath) {
    removeWorktree(cfg, task.workspacePath, branch, { force: true, deleteBranch });
  } else if (deleteBranch && branchExists(cfg.repository, branch)) {
    git(cfg.repository, ['branch', '-D', branch]);
  }
  updateTask(ctx.db, id, { workspacePath: null });
  recordEvent(ctx.db, 'workspace.removed', { taskId: id, payload: { reason, patch, branchDeleted, stash, mainCheckout: task.homeBranch !== null } });
  return { patch, branchDeleted, stash };
}

/**
 * `orca clean`: removes a finished task's worktree. Uncommitted changes
 * require force (they are saved as a patch either way).
 */
export function cleanTask(ctx: OrcaContext, id: number, opts: { force?: boolean; deleteBranch?: boolean } = {}): Released {
  const task = getTask(ctx.db, id);
  if (!FINISHED.includes(task.status)) {
    throw new Error(`T${id} is ${task.status}; stop it first (orca stop T${id}) or finish it`);
  }
  if (!task.workspacePath) throw new Error(`T${id} has no workspace`);
  if (!opts.force && existsSync(task.workspacePath) && hasUncommittedChanges(task.workspacePath)) {
    const keep = task.homeBranch ? 'saved as a patch and stashed' : 'saved as a patch first';
    throw new Error(`${task.workspacePath} has uncommitted changes; use --force (they are ${keep})`);
  }
  return releaseWorkspace(ctx, id, 'clean', opts);
}

/**
 * `orca task delete`: stops the task if needed, saves its work as a patch,
 * and removes its worktree and branch. The task stays in history (CANCELED).
 * A commit that was never pushed requires force.
 */
export async function deleteTask(ctx: OrcaContext, id: number, opts: { force?: boolean } = {}): Promise<Released> {
  const task = getTask(ctx.db, id);
  if (task.commitSha && !task.pushedRef && !opts.force) {
    throw new Error(`T${id} has a commit (${task.commitSha.slice(0, 10)}) that was never pushed; push it, or use --force to delete it`);
  }
  if (!FINISHED.includes(task.status)) await cancelTask(ctx, id);
  recordEvent(ctx.db, 'task.deleted', { taskId: id });
  return releaseWorkspace(ctx, id, 'deleted', { deleteBranch: true });
}

/**
 * Removes worktree folders no task owns (see cli/disk.ts). Registered git
 * worktrees are removed through git (so the repo forgets them); anything
 * else must look like an orca task folder (<root>/<project>/T<n>).
 */
export function removeOrphan(ctx: OrcaContext, path: string): void {
  const root = ctx.settings.workspace_root;
  if (!path.startsWith(`${root}/`) || !/\/T\d+$/.test(path)) throw new Error(`not an orca worktree folder: ${path}`);
  if (isMainWorktree(path)) throw new Error(`refusing to remove ${path}: it is a main checkout`);
  const common = gitTry(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common) {
    const repo = common.replace(/\/\.git$/, '');
    releaseSitesFrom(ctx, path, repo, null); // a local site still serving it goes back to the checkout
    git(repo, ['worktree', 'remove', '--force', path]);
    git(repo, ['worktree', 'prune']);
  } else {
    // Not a git worktree any more: its project is the folder above it (<root>/<project>/T<n>).
    const project = getProjectByName(ctx.db, basename(dirname(path)));
    if (project) releaseSitesFrom(ctx, path, loadProjectConfig(project.configPath).repository, null);
  }
  rmSync(path, { recursive: true, force: true });
  recordEvent(ctx.db, 'workspace.orphan_removed', { payload: { path } });
}
