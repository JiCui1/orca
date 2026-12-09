// `orca move-to-main T<id>`: moves a task that works in its own worktree
// into your main checkout, e.g. to see its changes on your local site
// (Valet/Herd serve the repo folder). From then on it is a main-checkout
// task like any other: the agent, tests and approved commands run there,
// and the checkout goes back to the branch it was on when you push (or
// when the finished task is cleaned up).
//
// How (nothing of yours is ever discarded):
//   1. refuse unless the agent and tests are not running, and the main
//      checkout is on a branch, clean, with no merge/rebase in progress and
//      no other task in it
//   2. save the task's changes as logs/T<id>/final.patch (a backup)
//   3. detach the worktree's HEAD so git lets the branch be checked out
//      elsewhere (the worktree's files stay as they are)
//   4. check the task's branch out in the main checkout and lay the
//      worktree's exact files on top, as uncommitted changes like before
//   5. check the result matches the worktree, then remove the worktree

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { recordEvent } from '../db/events.ts';
import { getTask, listTasks, updateTask } from '../db/tasks.ts';
import type { TaskStatus } from '../domain/task-states.ts';
import type { Task } from '../domain/types.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { claudeProjectsDir, encodeProjectDir } from '../sessions/claude.ts';
import { git, gitTry, workingTreeHash } from '../workspace/git.ts';
import { checkoutBusy, currentBranch } from '../workspace/main-checkout.ts';
import { removeWorktree } from '../workspace/worktree.ts';
import { archivePatch } from './cleanup.ts';
import { releaseSitesFrom } from './preview.ts';

/** No agent or test run is touching the worktree in these states. */
const MOVABLE: readonly TaskStatus[] = ['NEEDS_APPROVAL', 'BLOCKED', 'REVIEW_READY', 'DONE', 'COMMITTED', 'FAILED', 'CANCELED'];

export interface MovePlan {
  repo: string;
  /** The worktree the task leaves. */
  from: string;
  branch: string;
  /** Where the main checkout is now; it goes back there when the task is done. */
  home: string;
}

/** What a move would do, or throws why it can't happen now. */
export function planMoveToMain(ctx: OrcaContext, id: number): MovePlan {
  const task = getTask(ctx.db, id);
  const { cfg } = projectForTask(ctx, task);
  const repo = cfg.repository;
  if (!task.workspacePath) throw new Error(`T${id} has no workspace yet`);
  if (task.homeBranch || resolve(task.workspacePath) === resolve(repo)) throw new Error(`T${id} already works in your main checkout ${repo}`);
  if (!MOVABLE.includes(task.status)) throw new Error(`T${id} is ${task.status}; move it once the agent and tests have stopped`);
  if (!existsSync(task.workspacePath)) throw new Error(`T${id}'s worktree ${task.workspacePath} is gone`);
  const holder = listTasks(ctx.db).find((t) => t.id !== id && t.workspacePath && resolve(t.workspacePath) === resolve(repo));
  if (holder) throw new Error(`your main checkout is in use by T${holder.id}; push or clean it first`);
  const busy = checkoutBusy(repo);
  if (busy) throw new Error(`your main checkout ${repo} can't take T${id}: ${busy}`);
  const branch = currentBranch(task.workspacePath);
  if (!branch) throw new Error(`T${id}'s worktree is not on a branch`);
  return { repo, from: task.workspacePath, branch, home: currentBranch(repo) as string };
}

export function moveToMainCheckout(ctx: OrcaContext, id: number): MovePlan & { patch: string | null } {
  const plan = planMoveToMain(ctx, id);
  // A preview of the worktree ends: the site goes back to your checkout, which is where the task goes.
  releaseSitesFrom(ctx, plan.from, plan.repo, id);
  const task = getTask(ctx.db, id);
  const { cfg } = projectForTask(ctx, task);
  const { repo, from, branch, home } = plan;
  const tree = workingTreeHash(from);
  const patch = archivePatch(ctx, task);

  git(from, ['checkout', '--quiet', '--detach']);
  try {
    git(repo, ['checkout', '--quiet', branch]);
  } catch (err) {
    gitTry(from, ['checkout', '--quiet', branch]);
    throw err;
  }
  try {
    // HEAD -> the worktree's tree, in the index and the files; then unstage
    // so the task's changes are uncommitted, as they were in the worktree.
    git(repo, ['read-tree', '-m', '-u', 'HEAD', tree]);
    git(repo, ['reset', '--quiet']);
  } catch (err) {
    gitTry(repo, ['checkout', '--quiet', home]);
    gitTry(from, ['checkout', '--quiet', branch]);
    throw new Error(`could not move T${id}: ${err instanceof Error ? err.message : String(err)} (its worktree is unchanged${patch ? `; backup: ${patch}` : ''})`, { cause: err });
  }
  if (workingTreeHash(repo) !== tree) {
    throw new Error(`T${id}'s files in ${repo} don't match its worktree ${from}; both are kept, compare them before going on${patch ? ` (backup: ${patch})` : ''}`);
  }

  updateTask(ctx.db, id, { workspacePath: repo, homeBranch: home });
  copyClaudeSession(task, from, repo);
  removeWorktree(cfg, from, branch, { force: true });
  recordEvent(ctx.db, 'workspace.moved_to_main', { taskId: id, payload: { from, path: repo, branch, home, patch } });
  return { ...plan, patch };
}

/**
 * Claude Code keeps a conversation under the folder it ran in; copy it so
 * the agent can resume from the main checkout. (OpenCode keys sessions by
 * repository, so they follow the task already.)
 */
function copyClaudeSession(task: Task, from: string, to: string): void {
  if (task.agentType !== 'claude' || !task.sessionId) return;
  const dir = claudeProjectsDir();
  const src = join(dir, encodeProjectDir(from), `${task.sessionId}.jsonl`);
  const destDir = join(dir, encodeProjectDir(to));
  const dest = join(destDir, `${task.sessionId}.jsonl`);
  if (!existsSync(src) || existsSync(dest)) return;
  mkdirSync(destDir, { recursive: true });
  copyFileSync(src, dest);
}
