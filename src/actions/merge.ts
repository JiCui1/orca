// Merging a task's branch into the base branch, for personal projects
// (docs/auto-finish.md). Work projects merge through pull requests, which
// stay yours: this refuses any project that doesn't work on its base branch
// (settings projects.direct_roots / workspace.direct) unless the project
// opts in with finish.merge.
//
//   orca merge T20     commits first if needed (drafted one-line message),
//                      merges the branch into the base branch with a merge
//                      commit (--no-ff, like a merged PR), pushes the base
//                      branch (fast-forward only), runs finish.after.
//                      A task stacked on it (the next PR) moves onto the
//                      base branch right away (scheduler/stack.ts).
//
// Where the merge happens: in your checkout when it has the base branch
// checked out (git refuses if your uncommitted changes are in the way);
// otherwise without touching any checkout (git merge-tree + commit-tree,
// and the branch ref moved only if nobody moved it meanwhile). Conflicts:
// nothing changes, and orca says so.

import { recordEvent } from '../db/events.ts';
import { getTask, transitionTask, updateTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import type { ProjectConfig } from '../config/project-config.ts';
import type { Settings } from '../config/settings.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { git, gitTry, remoteUrl } from '../workspace/git.ts';
import { isAncestor } from '../workspace/merge-check.ts';
import { landStacked } from '../scheduler/stack.ts';
import { releaseWorkspace } from './cleanup.ts';
import { draft, type TextModel } from './drafts.ts';
import { commitTask, planPush, pushTask } from './review.ts';
import { worksOnBase } from './task-branches.ts';

/** Whether orca may merge this project's task branches into its base branch. */
export const mergesItself = (settings: Settings, cfg: ProjectConfig): boolean => cfg.finish.merge ?? worksOnBase(settings, cfg);

/** Why `orca merge T<id>` can't run (null: it can). */
export function mergeBlocker(ctx: OrcaContext, task: Task): string | null {
  const { cfg } = projectForTask(ctx, task);
  if (!mergesItself(ctx.settings, cfg)) return `${cfg.name} merges through pull requests (only personal projects merge with orca; finish.merge in its config to allow it)`;
  if (task.onBase) return `T${task.id} works directly on ${cfg.base_branch}: nothing to merge (orca push)`;
  if (task.stackedOn) return `T${task.id} is the next PR after T${task.stackedOn}: merge T${task.stackedOn} first`;
  if (!['REVIEW_READY', 'DONE', 'COMMITTED', 'PUSHED'].includes(task.status)) return `T${task.id} is ${task.status}`;
  if (task.status === 'DONE' && task.commitSha && isMerged(ctx, task)) return `T${task.id} is already merged`;
  return null;
}

function isMerged(ctx: OrcaContext, task: Task): boolean {
  const { cfg } = projectForTask(ctx, task);
  const base = gitTry(cfg.repository, ['rev-parse', '--verify', '--quiet', `refs/heads/${task.baseBranch ?? cfg.base_branch}`]);
  return Boolean(task.commitSha && base && isAncestor(cfg.repository, task.commitSha, base));
}

/** The checkout that has `branch` checked out, or null. */
function checkoutOf(repo: string, branch: string): string | null {
  let path: string | null = null;
  for (const line of git(repo, ['worktree', 'list', '--porcelain']).split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}` && path) return path;
  }
  return null;
}

/** Merges `sha` into `base` with a merge commit; returns the merge commit. Throws on conflicts (nothing changed). */
function mergeInto(cfg: ProjectConfig, base: string, sha: string, message: string): string {
  const repo = cfg.repository;
  const tip = git(repo, ['rev-parse', `refs/heads/${base}`]);
  if (isAncestor(repo, sha, tip)) return tip; // already in
  const where = checkoutOf(repo, base);
  if (where) {
    if (where !== repo) throw new Error(`${base} is checked out in ${where}; orca only merges in your main checkout (${repo})`);
    try {
      git(repo, ['merge', '--no-ff', '-m', message, sha]);
    } catch (err) {
      if (gitTry(repo, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])) gitTry(repo, ['merge', '--abort']);
      throw new Error(`git merge refused in ${repo}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}; nothing was merged`, { cause: err });
    }
    return git(repo, ['rev-parse', 'HEAD']);
  }
  const tree = gitTry(repo, ['merge-tree', '--write-tree', tip, sha]);
  if (!tree || !/^[0-9a-f]{40,64}$/.test(tree.split('\n')[0]!)) throw new Error(`${base} and the task's branch conflict; nothing was merged (merge it yourself)`);
  const merge = git(repo, ['commit-tree', tree.split('\n')[0]!, '-p', tip, '-p', sha, '-m', message]);
  git(repo, ['update-ref', `refs/heads/${base}`, merge, tip]); // refuses if the branch moved meanwhile
  return merge;
}

export interface MergeResult {
  done: string[];
}

/** `orca merge T<id>` (and automatic finish of a branch task): commit if needed, merge into the base branch, push it. */
export async function mergeTask(ctx: OrcaContext, id: number, opts: { message?: string; model?: TextModel; by?: 'you' | 'orca' } = {}): Promise<MergeResult> {
  let task = getTask(ctx.db, id);
  const why = mergeBlocker(ctx, task);
  if (why) throw new Error(why);
  const { cfg } = projectForTask(ctx, task);
  const done: string[] = [];
  if (!task.commitSha) {
    const message = opts.message?.trim() || (await draft(ctx, id, 'commit', { regen: true, model: opts.model })).text;
    const sha = commitTask(ctx, id, message, { by: opts.by });
    done.push(`committed ${sha.slice(0, 10)} "${message.split('\n')[0]}"`);
    task = getTask(ctx.db, id);
  }
  const sha = task.commitSha!;
  const base = task.baseBranch ?? cfg.base_branch;
  const branch = task.branchName ?? task.pushBranch ?? `T${id}`;
  const merge = mergeInto(cfg, base, sha, `Merge branch '${branch}'`);
  done.push(`merged ${branch} into ${base} (${merge.slice(0, 10)})`);
  recordEvent(ctx.db, 'git.merged', { taskId: id, payload: { branch, base, merge } });

  let pushed = false;
  if (remoteUrl(cfg.repository, cfg.remote)) {
    try {
      git(cfg.repository, ['push', cfg.remote, `${merge}:refs/heads/${base}`]); // never forced: a remote that moved on refuses
      gitTry(cfg.repository, ['fetch', '-q', cfg.remote, base]); // so the next PR sees the merge (scheduler/stack.ts)
      pushed = true;
      done.push(`pushed ${cfg.remote}/${base}`);
    } catch (err) {
      done.push(`not pushed: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  } else done.push('no remote to push to');

  if (task.status === 'COMMITTED') {
    if (pushed) transitionTask(ctx.db, id, 'PUSHED', { from: ['COMMITTED'], patch: { pushedRef: `${cfg.remote}/${base}`, notice: null }, event: { merged: base } });
    else transitionTask(ctx.db, id, 'DONE', { from: ['COMMITTED'], patch: { currentActivity: null, notice: null }, event: { merged: base } });
  } else updateTask(ctx.db, id, { notice: null });
  if (task.homeBranch && task.workspacePath) {
    try {
      releaseWorkspace(ctx, id, `merged into ${base}: main checkout returned`);
    } catch (err) {
      done.push(`could not switch your checkout back to ${task.homeBranch}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  done.push(...landStacked(ctx, id));
  return { done };
}

/** Why `orca finish T<id>` can't run (null: it can): personal projects only, after your review. */
export function finishBlocker(ctx: OrcaContext, task: Task): string | null {
  const { cfg } = projectForTask(ctx, task);
  if (!mergesItself(ctx.settings, cfg)) return `${cfg.name} goes through pull requests: orca commit T${task.id}, then orca push T${task.id}`;
  if (!task.onBase) return mergeBlocker(ctx, task);
  if (task.stackedOn) return `T${task.id} is the next PR after T${task.stackedOn}: finish T${task.stackedOn} first`;
  if (!['REVIEW_READY', 'DONE', 'COMMITTED'].includes(task.status)) return `T${task.id} is ${task.status}`;
  return null;
}

/**
 * `orca finish T<id>` (panel f): you reviewed it and it's good. Personal
 * projects: commits it (drafted message unless you give one), gets it into
 * the base branch (pushes it when the task works on it, merges the branch
 * otherwise). finish.after is the caller's (CLI/panel), as for orca merge.
 */
export async function finishTask(ctx: OrcaContext, id: number, opts: { message?: string; model?: TextModel } = {}): Promise<MergeResult> {
  const task = getTask(ctx.db, id);
  const why = finishBlocker(ctx, task);
  if (why) throw new Error(why);
  if (!task.onBase) return mergeTask(ctx, id, opts);
  const done: string[] = [];
  if (!task.commitSha) {
    const message = opts.message?.trim() || (await draft(ctx, id, 'commit', { regen: true, model: opts.model })).text;
    const sha = commitTask(ctx, id, message); // you asked for it: your decision
    done.push(`committed ${sha.slice(0, 10)} "${message.split('\n')[0]}"`);
  }
  const plan = planPush(ctx, id);
  if (!plan.remoteUrl) {
    transitionTask(ctx.db, id, 'DONE', { from: ['COMMITTED'], patch: { currentActivity: null, notice: null } });
    done.push('no remote to push to');
    return { done };
  }
  const r = pushTask(ctx, id, plan);
  done.push(`pushed ${plan.remote}/${plan.branch}`, ...(r.mainCheckout ? [r.mainCheckout] : []), ...landStacked(ctx, id));
  return { done };
}
