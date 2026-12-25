// Human-driven commit and push. Orca never commits or pushes on its own:
// the human supplies the commit message and confirms the branch name.

import { recordEvent } from '../db/events.ts';
import { insertSignal } from '../db/outcomes.ts';
import { getTask, transitionTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { isAncestor } from '../workspace/merge-check.ts';
import { releaseWorkspace } from './cleanup.ts';
import { recordOutcome } from './track-record.ts';
import { branchPrefixes } from '../workspace/branches.ts';
import { isOrcaBranch } from '../workspace/worktree.ts';
import { git, isValidBranchName, remoteUrl, workingTreeHash } from '../workspace/git.ts';

function requireWorkspace(task: Task): string {
  if (!task.workspacePath) throw new Error(`T${task.id} has no workspace`);
  return task.workspacePath;
}

/** Files that differ between the verified tree and the current worktree. */
export function changesSinceVerification(task: Task): string[] {
  const ws = requireWorkspace(task);
  if (!task.verifiedTree) return [];
  const current = workingTreeHash(ws);
  if (current === task.verifiedTree) return [];
  return git(ws, ['diff', '--name-only', task.verifiedTree, current]).split('\n').filter(Boolean);
}

/**
 * Marks work as finished. In review: without committing it (a step of a
 * bigger feature you commit at the end, or work you keep uncommitted); you
 * can still commit and push it later. Committed: you pushed or merged it
 * yourself, so orca won't push it. Nothing in the worktree or on the remote changes.
 */
export function markDone(ctx: OrcaContext, id: number): void {
  const task = getTask(ctx.db, id);
  if (task.status !== 'REVIEW_READY' && task.status !== 'COMMITTED') throw new Error(`T${id} is ${task.status}; only tasks in review or committed can be marked done`);
  if (task.status === 'REVIEW_READY') recordOutcome(ctx, task, 'accepted');
  if (!transitionTask(ctx.db, id, 'DONE', { from: ['REVIEW_READY', 'COMMITTED'], patch: { currentActivity: null, notice: null } })) {
    throw new Error(`T${id} changed meanwhile; look again`);
  }
  // Committed and done (you pushed or merged it yourself): its work is in its commit, so your checkout is yours again.
  if (task.status === 'COMMITTED' && task.homeBranch && task.workspacePath) releaseWorkspace(ctx, id, 'done: committed work, main checkout returned');
}

/**
 * Commits everything in the worktree with the human's message (in review,
 * or later, once you marked it done). Refuses if
 * files changed after verification passed (unless force).
 */
export function commitTask(ctx: OrcaContext, id: number, message: string, opts: { force?: boolean; by?: 'you' | 'orca' } = {}): string {
  const task = getTask(ctx.db, id);
  if (task.status !== 'REVIEW_READY' && task.status !== 'DONE') throw new Error(`T${id} is ${task.status}; only tasks in review or done can be committed`);
  if (task.commitSha) throw new Error(`T${id} is already committed (${task.commitSha.slice(0, 10)})`);
  if (task.stackedOn) {
    // Committing now would put the earlier PR's work into this PR's commits.
    throw new Error(`T${id} is the next PR after T${task.stackedOn}: commit it once T${task.stackedOn}'s PR is merged (orca then moves it onto the base branch by itself)`);
  }
  if (!message.trim()) throw new Error('a commit message is required');
  const ws = requireWorkspace(task);
  const head = git(ws, ['rev-parse', 'HEAD']);
  if (task.baseCommit && head !== task.baseCommit) throw new Error(`T${id}'s branch moved since the task started; inspect it manually`);
  const changed = changesSinceVerification(task);
  if (changed.length && !opts.force) {
    throw new Error(`files changed after verification passed:\n  ${changed.join('\n  ')}\nUse --force to commit anyway.`);
  }
  if (task.status === 'REVIEW_READY') recordOutcome(ctx, task, 'accepted', opts.by); // from DONE: recorded when it was marked done
  git(ws, ['add', '-A']);
  git(ws, ['commit', '-m', message]);
  const sha = git(ws, ['rev-parse', 'HEAD']);
  transitionTask(ctx.db, id, 'COMMITTED', { from: ['REVIEW_READY', 'DONE'], patch: { commitSha: sha, notice: null }, event: { sha } });
  return sha;
}

/**
 * Suggests the branch to push to: the name the human chose for the task,
 * else the branch it continued, else the agent's proposal, else the repo's
 * most used prefix ("feature/") + title slug.
 */
export function suggestBranch(ctx: OrcaContext, id: number): string {
  const task = getTask(ctx.db, id);
  if (task.onBase) return task.branchName ?? projectForTask(ctx, task).cfg.base_branch;
  // A name orca gave the task gives way to the branch it actually continued (a dependency's).
  if (task.pushBranch && !(task.branchAuto && task.branchName && task.branchName !== task.pushBranch)) return task.pushBranch;
  if (task.startRef) return task.startRef; // continuing a branch: push back onto it
  // Continuing an earlier task's branch that you named (hotfix/x): push it under that name.
  if (task.branchName && !isOrcaBranch(task.branchName)) return task.branchName;
  if (task.suggestedBranch && isValidBranchName(task.suggestedBranch)) return task.suggestedBranch;
  const { cfg } = projectForTask(ctx, task);
  const slug = task.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || `task-${id}`;
  return `${branchPrefixes(cfg.repository, cfg.remote)[0]?.prefix ?? 'feature/'}${slug}`;
}

export interface PushPlan {
  remote: string;
  remoteUrl: string | null;
  branch: string;
  sha: string;
  /** The remote branch exists and this push fast-forwards it. */
  updatesExisting: boolean;
}

/** Sha of <remote>/<branch> on the remote itself, or null if it doesn't exist. */
function remoteBranchSha(repo: string, remote: string, branch: string): string | null {
  const line = git(repo, ['ls-remote', '--heads', remote, `refs/heads/${branch}`]);
  return line ? (line.split(/\s/)[0] ?? null) : null;
}

export function planPush(ctx: OrcaContext, id: number, branch?: string): PushPlan {
  const task = getTask(ctx.db, id);
  if (task.status !== 'COMMITTED') throw new Error(`T${id} is ${task.status}; commit it first (orca commit)`);
  const { cfg } = projectForTask(ctx, task);
  const name = branch ?? suggestBranch(ctx, id);
  if (!isValidBranchName(name)) throw new Error(`invalid branch name "${name}"`);
  const ws = requireWorkspace(task);
  const sha = git(ws, ['rev-parse', 'HEAD']);
  const url = remoteUrl(cfg.repository, cfg.remote);
  const existing = url ? remoteBranchSha(cfg.repository, cfg.remote, name) : null;
  return { remote: cfg.remote, remoteUrl: url, branch: name, sha, updatesExisting: existing !== null && name === task.startRef };
}

/**
 * Pushes the committed sha to <remote>/<branch>. Never force-pushes. An
 * existing remote branch is refused, except the branch the task continued
 * (start_from), which is fast-forwarded when the commit builds on it. Runs git from the main repository (refs are
 * shared with worktrees) so relative remote URLs resolve correctly; this
 * does not touch the main checkout's files.
 */
export function pushTask(ctx: OrcaContext, id: number, plan: PushPlan): { mainCheckout: string | null } {
  const task = getTask(ctx.db, id);
  const { cfg } = projectForTask(ctx, task);
  if (!plan.remoteUrl) throw new Error(`remote "${plan.remote}" is not configured`);
  if (task.commitSha !== plan.sha) throw new Error(`T${id}'s HEAD changed since commit; inspect the worktree`);
  const existing = remoteBranchSha(cfg.repository, plan.remote, plan.branch);
  // An existing branch is only updated when the task continued that very
  // branch (start_from), and only as a fast-forward. Never the base branch.
  // A personal project's task pushes its base branch, as a fast-forward only (checked below).
  const onBase = task.onBase === 1 && plan.branch === (task.baseBranch ?? cfg.base_branch);
  if (existing && plan.branch !== task.startRef && !onBase) {
    throw new Error(`branch "${plan.branch}" already exists on ${plan.remote}; choose another name`);
  }
  if (existing && !isAncestor(cfg.repository, existing, plan.sha)) {
    throw new Error(`branch "${plan.branch}" on ${plan.remote} has commits this task does not build on; choose another name, or update it yourself`);
  }
  git(cfg.repository, ['push', plan.remote, `${plan.sha}:refs/heads/${plan.branch}`]);
  transitionTask(ctx.db, id, 'PUSHED', {
    from: ['COMMITTED'],
    patch: { pushedRef: `${plan.remote}/${plan.branch}`, notice: null },
    event: { remote: plan.remote, branch: plan.branch, sha: plan.sha },
  });
  recordEvent(ctx.db, 'git.pushed', { taskId: id, payload: { remote: plan.remote, branch: plan.branch } });
  // A task in the main checkout gives it back right away: the work is on the remote.
  if (!task.homeBranch || !task.workspacePath) return { mainCheckout: null };
  try {
    releaseWorkspace(ctx, id, 'pushed: main checkout returned');
    return { mainCheckout: `main checkout switched back to ${task.homeBranch}` };
  } catch (err) {
    return { mainCheckout: `could not switch the main checkout back to ${task.homeBranch}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** You did a finished task's manual checks ("check later"): it leaves the inbox. */
export function markChecked(ctx: OrcaContext, id: number, failed?: string): void {
  const t = getTask(ctx.db, id);
  if (!['DONE', 'COMMITTED', 'PUSHED', 'REVIEW_READY'].includes(t.status)) throw new Error(`T${id} is ${t.status}: only finished tasks have checks to do later`);
  recordEvent(ctx.db, 'task.checked', { taskId: id, payload: failed ? { failed } : {} });
  // The track record: a failed check means verification missed something.
  insertSignal(ctx.db, { taskId: id, projectId: t.projectId, kind: failed ? 'check_failed' : 'check_ok', detail: failed ?? '' });
}
