// The next PR of a feature (docs/pull-request-parts.md). A large feature is
// split into PRs that are merged one after another (merge commits). Work for
// the next PR may start while the earlier one is in review, but it must not
// end up in that PR's commits, so:
//
//   start     the task gets its own worktree on top of the earlier task's
//             work (a snapshot of it, not a commit of yours); its own changes
//             stay uncommitted, and orca refuses to commit or push it
//   earlier   the earlier task's work changed (review fixes): orca moves this
//   changes   task's uncommitted changes onto it (a 3-way merge of the files;
//             no commit is rewritten) and checks it again
//   merged    the earlier task's commit is on the remote base branch (its PR
//             was merged): orca moves the changes onto the base branch, the
//             task's branch now starts there, and it may be committed: its
//             PR holds only its own commits. When the move leaves its files
//             and diff exactly as they were checked, it stays in review (no
//             second check); otherwise it is checked again. orca finish /
//             orca merge check right away (landStacked); else the outside-orca
//             pass does
//   conflict  nothing is changed; a notice lists the files
//
// Before every move the changes are saved as logs/T<id>/stack-<time>.patch.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskLogDir } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { listTasks, transitionTask, updateTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { git, gitTry, workingTreeHash } from '../workspace/git.ts';
import { isAncestor, SNAPSHOT_ENV } from '../workspace/merge-check.ts';
import { type OrcaContext, projectForTask } from './context.ts';
import { holderOf } from './dependencies.ts';
import { worksOnBase } from '../actions/task-branches.ts';

/** The task (holding the earlier PR's work now) this one waits for, or null. */
export function waitsForPr(ctx: OrcaContext, task: Pick<Task, 'stackedOn'>): Task | null {
  return task.stackedOn ? holderOf(ctx, task.stackedOn) : null;
}

/** True when `dep`'s commit is on the remote base branch: its PR was merged. */
export function prMerged(ctx: OrcaContext, dep: Task, base: string): boolean {
  if (!dep.commitSha) return false;
  const { cfg } = projectForTask(ctx, dep);
  // No remote: merged into the local base branch (orca merge on a personal project without a remote).
  const remoteBase = gitTry(cfg.repository, ['rev-parse', '--verify', '--quiet', `refs/remotes/${cfg.remote}/${base}`]) ?? gitTry(cfg.repository, ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`]);
  return Boolean(remoteBase && isAncestor(cfg.repository, dep.commitSha, remoteBase));
}

/** The commit holding `dep`'s work as it is now: its HEAD, or a snapshot of its uncommitted files on top. */
export function stackBase(ctx: OrcaContext, dep: Task): { commit: string; tree: string } {
  const ws = dep.workspacePath;
  if (ws && existsSync(ws)) {
    const head = git(ws, ['rev-parse', 'HEAD']);
    const tree = workingTreeHash(ws);
    if (tree === git(ws, ['rev-parse', `${head}^{tree}`])) return { commit: head, tree };
    return { commit: git(ws, ['commit-tree', tree, '-p', head, '-m', `orca: T${dep.id}'s work so far (a snapshot, not one of your commits)`], SNAPSHOT_ENV), tree };
  }
  if (dep.commitSha) {
    const { cfg } = projectForTask(ctx, dep);
    return { commit: dep.commitSha, tree: git(cfg.repository, ['rev-parse', `${dep.commitSha}^{tree}`]) };
  }
  throw new Error(`T${dep.id}'s work is no longer in a workspace`);
}

/** Where a next-PR task starts: on the earlier task's work, or on the base branch if that PR is merged already. */
export function stackStart(ctx: OrcaContext, task: Task): string[] {
  const dep = waitsForPr(ctx, task);
  if (!dep) return [];
  const { cfg } = projectForTask(ctx, task);
  const base = task.baseBranch ?? cfg.base_branch;
  if (prMerged(ctx, dep, base)) {
    updateTask(ctx.db, task.id, { stackedOn: null, stackTree: null });
    return [git(cfg.repository, ['rev-parse', `refs/remotes/${cfg.remote}/${base}`])];
  }
  const b = stackBase(ctx, dep);
  updateTask(ctx.db, task.id, { stackTree: b.tree });
  return [b.commit];
}

/**
 * Moves the uncommitted changes in `ws` from `oldBase` onto `newBase`: a
 * 3-way merge of the files (git merge-tree), then the branch is reset to
 * `newBase` and the merged files laid on top, uncommitted. Nothing changes
 * on a conflict.
 */
export function moveWork(ws: string, oldBase: string, newBase: string, beforeApply: () => string | null = () => null): { ok: true; patch: string | null } | { ok: false; conflicts: string[]; patch: null } {
  const work = git(ws, ['commit-tree', workingTreeHash(ws), '-p', oldBase, '-m', 'orca: work to move'], SNAPSHOT_ENV);
  const r = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', `--merge-base=${oldBase}`, newBase, work], { cwd: ws, encoding: 'utf8' });
  const lines = r.stdout.split('\n');
  if (r.status === 1) return { ok: false, conflicts: lines.slice(1, lines.indexOf('', 1) === -1 ? undefined : lines.indexOf('', 1)).filter(Boolean), patch: null };
  if (r.status !== 0) throw new Error(`git merge-tree failed: ${r.stderr.trim()}`);
  const tree = lines[0]!.trim();
  const patch = beforeApply(); // a backup of the changes, saved before anything is touched
  git(ws, ['reset', '-q', '--hard', newBase]);
  git(ws, ['read-tree', '--reset', '-u', tree]);
  git(ws, ['reset', '-q']);
  const now = workingTreeHash(ws);
  if (now !== tree) throw new Error(`moved work doesn't match (${now} vs ${tree}); the saved patch has the changes${patch ? `: ${patch}` : ''}`);
  return { ok: true, patch };
}

function savePatch(ctx: OrcaContext, task: Task): string {
  const dir = taskLogDir(ctx.paths, task.id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `stack-${Date.now()}.patch`);
  writeFileSync(path, `${git(task.workspacePath!, ['diff', '--binary', task.baseCommit!, workingTreeHash(task.workspacePath!)])}\n`);
  return path;
}

/** Checks one next-PR task; returns what changed (for orca sync), or null. */
export function checkStack(ctx: OrcaContext, task: Task): string | null {
  const dep = waitsForPr(ctx, task);
  if (!dep || !task.workspacePath || !task.baseCommit || !existsSync(task.workspacePath)) return null;
  if (task.status !== 'REVIEW_READY' && task.status !== 'DONE') return null; // agent or tests busy: next pass
  if (dep.status === 'RUNNING' || dep.status === 'VERIFYING' || dep.status === 'REPAIRING') return null;
  const { cfg } = projectForTask(ctx, task);
  const base = task.baseBranch ?? cfg.base_branch;
  const id = `T${task.id}`;
  const merged = prMerged(ctx, dep, base);
  let target: { commit: string; tree: string };
  if (merged) {
    const commit = git(cfg.repository, ['rev-parse', `refs/remotes/${cfg.remote}/${base}`]);
    target = { commit, tree: git(cfg.repository, ['rev-parse', `${commit}^{tree}`]) };
  } else {
    if (dep.status === 'FAILED' || dep.status === 'CANCELED') return null;
    target = stackBase(ctx, dep);
    if (target.tree === task.stackTree) return null; // nothing new underneath
  }
  const prior = task.notice ? (JSON.parse(task.notice) as { kind?: string; ref?: string }) : null;
  if (prior?.kind === 'stack_conflict' && prior.ref === target.tree) return null; // same conflict as last time (trees are stable; snapshot commits aren't)
  const moved = moveWork(task.workspacePath, task.baseCommit, target.commit, () => savePatch(ctx, task));
  const patch = moved.patch;
  if (!moved.ok) {
    const text = `can't move its changes onto ${merged ? `${cfg.remote}/${base} (T${dep.id}'s PR merged)` : `T${dep.id}'s changed work`}: conflicts in ${moved.conflicts.slice(0, 5).join(', ')}; nothing was changed, resolve by hand`;
    updateTask(ctx.db, task.id, { notice: JSON.stringify({ kind: 'stack_conflict', text, ref: target.tree, at: new Date().toISOString() }) });
    recordEvent(ctx.db, 'stack.conflict', { taskId: task.id, payload: { dep: dep.id, merged, files: moved.conflicts } });
    return `${id}: ${text}`;
  }
  // The PR it was stacked on merged exactly as this task was checked on top of
  // it: same files, same diff. The earlier checks still hold; it stays in review.
  const unchanged = merged && task.status === 'REVIEW_READY' && target.tree === task.startTree && task.verifiedTree !== null && workingTreeHash(task.workspacePath) === task.verifiedTree;
  // ...unless a plain verified task would finish by itself: that happens after a check.
  const autoFinishes = task.evidenceVerdict === 'verified' && (cfg.finish.auto ?? (ctx.settings.projects.auto_finish && worksOnBase(ctx.settings, cfg)));
  if (unchanged && !autoFinishes) {
    updateTask(ctx.db, task.id, { baseCommit: target.commit, startTree: target.tree, stackTree: null, stackedOn: null, notice: null });
    recordEvent(ctx.db, 'stack.merged', { taskId: task.id, payload: { dep: dep.id, base: target.commit, patch, unchanged: true } });
    return `${id}: T${dep.id}'s PR is merged → its work now starts on ${base}, files unchanged: it can be finished`;
  }
  const activity = merged ? `moved onto ${base} after T${dep.id}'s PR merged; checking again` : `moved onto T${dep.id}'s changed work; checking again`;
  transitionTask(ctx.db, task.id, 'VERIFYING', {
    from: ['REVIEW_READY', 'DONE'],
    patch: {
      baseCommit: target.commit,
      startTree: target.tree,
      stackTree: merged ? null : target.tree,
      stackedOn: merged ? null : task.stackedOn,
      verifiedTree: null,
      notice: null,
      currentActivity: activity,
    },
    event: { stack: merged ? 'merged' : 'moved', dep: dep.id },
  });
  recordEvent(ctx.db, merged ? 'stack.merged' : 'stack.moved', { taskId: task.id, payload: { dep: dep.id, base: target.commit, patch } });
  return merged ? `${id}: T${dep.id}'s PR is merged → its work now starts on ${base}; can be committed once checked` : `${id}: T${dep.id}'s work changed → moved on top of it`;
}

/** Right after T<id> landed in the base branch (orca finish/merge): move the tasks stacked on it now. */
export function landStacked(ctx: OrcaContext, id: number): string[] {
  const out: string[] = [];
  for (const t of listTasks(ctx.db, { statuses: ['REVIEW_READY', 'DONE'] }).filter((x) => x.stackedOn && holderOf(ctx, x.stackedOn).id === id)) {
    try {
      const c = checkStack(ctx, t);
      if (c) out.push(c);
    } catch (err) {
      out.push(`T${t.id}: couldn't move it onto the base branch (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return out;
}

/** Every next-PR task (called with the outside-orca pass, after the fetch). */
export function checkStacks(ctx: OrcaContext): string[] {
  const out: string[] = [];
  for (const t of listTasks(ctx.db, { statuses: ['REVIEW_READY', 'DONE'] }).filter((x) => x.stackedOn)) {
    try {
      const c = checkStack(ctx, t);
      if (c) out.push(c);
    } catch (err) {
      out.push(`T${t.id}: couldn't check its PR stack (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return out;
}
