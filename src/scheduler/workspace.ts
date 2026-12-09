// Where a task works: the workspace of the one dependency it continues
// (see dependencies.ts), else the main checkout when it is free (and the
// project allows it), otherwise its own worktree. See
// workspace/main-checkout.ts for what "free" means and the safety rules.

import { movePreview } from '../db/previews.ts';
import { existsSync } from 'node:fs';
import type { ProjectConfig } from '../config/project-config.ts';
import { hasEvent, recordEvent } from '../db/events.ts';
import { listTasks, transitionTask, updateTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { branchExists, git } from '../workspace/git.ts';
import { assertOnTaskBranch, claimMainCheckout, currentBranch, mainCheckoutUnavailable } from '../workspace/main-checkout.ts';
import { ensureWorktree, validateRepository, workBranchFor, type Workspace } from '../workspace/worktree.ts';
import type { OrcaContext } from './context.ts';
import { continuationOf, startPointsFor } from './dependencies.ts';
import { stackStart } from './stack.ts';

export interface TaskWorkspace extends Workspace {
  /** Branch to return the main checkout to; null for a worktree. */
  homeBranch: string | null;
}

/**
 * Finds or creates the task's workspace. Synchronous on purpose: the caller
 * records the result before yielding, so two tasks started in the same tick
 * can't both claim the main checkout.
 */
export function prepareWorkspace(ctx: OrcaContext, task: Task, cfg: ProjectConfig): TaskWorkspace {
  const from = task.workspacePath ? null : continuationOf(ctx, task);
  if (from) return continueIn(ctx, task, from);
  // A personal project's task works on the base branch itself, in your checkout (no new branch).
  const branch = task.onBase ? (task.branchName ?? cfg.base_branch) : workBranchFor(task);
  if (task.onBase && !task.workspacePath) {
    const why = mainCheckoutBlocker(ctx, task, cfg);
    if (why) throw new Error(`works directly on ${cfg.base_branch} in ${cfg.repository}, but ${why}`);
    const ws = claimMainCheckout(cfg, task.id, branch);
    recordEvent(ctx.db, 'workspace.main_checkout', { taskId: task.id, payload: { path: ws.path, branch, home: cfg.base_branch, onBase: true } });
    return { ...ws, homeBranch: cfg.base_branch };
  }
  // A branch the human named must be new when the task first starts (it was
  // checked at creation; refuse rather than build on someone else's branch).
  if (!task.onBase && !task.branchName && task.pushBranch && branchExists(cfg.repository, task.pushBranch)) {
    throw new Error(`branch ${task.pushBranch} was created meanwhile; delete or rename it, or create the task with another --branch`);
  }
  if (task.workspacePath && task.homeBranch) {
    assertOnTaskBranch(cfg, branch);
    return { path: task.workspacePath, branch, baseCommit: task.baseCommit ?? '', reused: true, homeBranch: task.homeBranch };
  }
  // A worktree taken over from a dependency keeps that task's folder (…/T4).
  if (task.workspacePath && existsSync(task.workspacePath) && hasEvent(ctx.db, task.id, 'workspace.continued')) {
    if (currentBranch(task.workspacePath) !== branch) throw new Error(`${task.workspacePath} is not on T${task.id}'s branch ${branch}`);
    return { path: task.workspacePath, branch, baseCommit: task.baseCommit ?? '', reused: true, homeBranch: null };
  }
  const startPoints = task.stackedOn ? stackStart(ctx, task) : startPointsFor(ctx, task);
  if (!task.workspacePath && cfg.workspace.use_main_checkout && startPoints.length === 0) {
    const why = mainCheckoutBlocker(ctx, task, cfg);
    if (!why) {
      const ws = claimMainCheckout(cfg, task.id, branch);
      recordEvent(ctx.db, 'workspace.main_checkout', { taskId: task.id, payload: { path: ws.path, branch: ws.branch, home: cfg.base_branch } });
      return { ...ws, homeBranch: cfg.base_branch };
    }
    recordEvent(ctx.db, 'workspace.main_checkout_busy', { taskId: task.id, payload: { reason: why } });
  }
  return { ...ensureWorktree(cfg, ctx.settings.workspace_root, task.id, startPoints, branch), homeBranch: null };
}

/**
 * Takes over the dependency's worktree (or main checkout) and branch, with
 * its work in it. The dependency becomes CONTINUED (compare-and-set: if you
 * committed or changed it meanwhile this throws and the task is blocked).
 * The task's own diff starts at HEAD, so it includes the dependency's
 * uncommitted work: committing this task commits the whole feature.
 */
function continueIn(ctx: OrcaContext, task: Task, from: Task): TaskWorkspace {
  const path = from.workspacePath as string;
  const branch = currentBranch(path);
  if (!branch) throw new Error(`T${from.id}'s workspace ${path} is not on a branch`);
  const head = git(path, ['rev-parse', 'HEAD']);
  // This task owns the workspace first, so a crash in between never leaves the work without an owner.
  // Continuing a next-PR task carries its wait for the earlier PR on.
  updateTask(ctx.db, task.id, { workspacePath: path, homeBranch: from.homeBranch, branchName: branch, baseCommit: head, stackedOn: from.stackedOn, stackTree: from.stackTree });
  const moved = transitionTask(ctx.db, from.id, 'CONTINUED', {
    from: ['REVIEW_READY', 'DONE', 'COMMITTED'],
    patch: { workspacePath: null, homeBranch: null, continuedIn: task.id },
    event: { continuedIn: task.id },
  });
  if (!moved) {
    updateTask(ctx.db, task.id, { workspacePath: null, homeBranch: null, branchName: null, baseCommit: null });
    throw new Error(`T${from.id} changed while T${task.id} was starting; orca retry T${task.id}`);
  }
  movePreview(ctx.db, from.id, task.id); // a preview of the folder now shows this task
  // Setup (composer install, …) already ran there.
  if (hasEvent(ctx.db, from.id, 'workspace.ready')) recordEvent(ctx.db, 'workspace.ready', { taskId: task.id });
  recordEvent(ctx.db, 'workspace.continued', { taskId: task.id, payload: { from: from.id, path, branch } });
  return { path, branch, baseCommit: head, reused: true, homeBranch: from.homeBranch };
}

export function mainCheckoutBlocker(ctx: OrcaContext, task: Task, cfg: ProjectConfig): string | null {
  const holder = listTasks(ctx.db).find((t) => t.id !== task.id && t.workspacePath === cfg.repository);
  if (holder) return `T${holder.id} is using it`;
  return mainCheckoutUnavailable(cfg, validateRepository(cfg));
}
