// Workspace conflict detection across tasks of the same project.
//
// Each task's current work is snapshotted as a commit object (see
// workspace/merge-check.ts), then compared:
//   - with every other unfinished task of the project (skipping tasks that
//     depend on each other, since one already contains the other), and
//   - with the base branch, if it moved since the task started.
// Two tasks "overlap" when they change the same files; they "conflict" when
// `git merge-tree` says merging them would conflict. Read-only: no
// checkout, index or ref is touched (except `fetch`, which the human asks for).

import { existsSync } from 'node:fs';
import type { ProjectConfig } from '../config/project-config.ts';
import { recordEvent } from '../db/events.ts';
import { listDependencies } from '../db/dependencies.ts';
import { listProjects } from '../db/projects.ts';
import { getTask, listTasks } from '../db/tasks.ts';
import type { TaskStatus } from '../domain/task-states.ts';
import { type Task, taskLabel } from '../domain/types.ts';
import { git, gitTry, resolveBaseRef } from '../workspace/git.ts';
import { changedFiles, isAncestor, mergeConflicts, snapshotCommit } from '../workspace/merge-check.ts';
import { type OrcaContext, projectForTask } from './context.ts';

export interface Overlap {
  project: string;
  /** Task label, e.g. "T3". */
  a: string;
  /** Another task ("T5") or the base branch ("origin/develop"). */
  b: string;
  /** Files both sides changed. */
  files: string[];
  /** Files that would conflict when merged; empty means they merge cleanly. */
  conflicts: string[];
}

/** Tasks that have (or may still get) work in a worktree. */
const CHECKED: readonly TaskStatus[] = [
  'READY',
  'RUNNING',
  'NEEDS_APPROVAL',
  'VERIFYING',
  'REPAIRING',
  'REVIEW_READY',
  'DONE',
  'COMMITTED',
  'BLOCKED',
];

interface Snapshot {
  task: Task;
  base: string;
  commit: string;
  files: string[];
}

function snapshot(task: Task): Snapshot | null {
  const ws = task.workspacePath;
  if (!ws || !task.baseCommit || !existsSync(ws)) return null;
  const commit = task.status === 'COMMITTED' && task.commitSha ? task.commitSha : snapshotCommit(ws, task.baseCommit);
  if (!commit) return null;
  return { task, base: task.baseCommit, commit, files: changedFiles(ws, task.baseCommit, commit) };
}

/** The newest known state of the base branch (local or remote-tracking). */
function baseTarget(cfg: ProjectConfig): { label: string; sha: string } | null {
  const base = resolveBaseRef(cfg.repository, cfg.base_branch, cfg.remote);
  return base ? { label: base.ref, sha: base.sha } : null;
}

/** All tasks `id` builds on, directly or through other dependencies. */
function ancestors(ctx: OrcaContext, id: number, seen = new Set<number>()): Set<number> {
  for (const dep of listDependencies(ctx.db, id)) {
    if (!seen.has(dep)) {
      seen.add(dep);
      ancestors(ctx, dep, seen);
    }
  }
  return seen;
}

const intersect = (a: string[], b: string[]) => {
  const set = new Set(b);
  return a.filter((f) => set.has(f));
};

/**
 * Overlaps between unfinished tasks, and between each task and its base
 * branch. `taskId` limits the result to pairs involving that task.
 * `fetch` first updates the remote-tracking base branch (network; human-initiated only).
 */
export function findConflicts(ctx: OrcaContext, opts: { projectId?: number; taskId?: number; fetch?: boolean } = {}): Overlap[] {
  const out: Overlap[] = [];
  const projects = listProjects(ctx.db).filter((p) => opts.projectId === undefined || p.id === opts.projectId);
  for (const p of projects) {
    const tasks = listTasks(ctx.db, { statuses: CHECKED, projectId: p.id });
    if (!tasks.length || (opts.taskId !== undefined && !tasks.some((t) => t.id === opts.taskId))) continue;
    // Tasks may have their own base branch (a hotfix on master): each is
    // checked against its own, and only tasks with the same base are paired.
    const { cfg } = projectForTask(ctx, tasks[0] as Task);
    const baseOf = (t: Task) => projectForTask(ctx, t).cfg.base_branch;
    if (opts.fetch) for (const b of new Set(tasks.map(baseOf))) git(cfg.repository, ['fetch', '--quiet', cfg.remote, b]);
    const snaps = tasks.map(snapshot).filter((s): s is Snapshot => s !== null);
    const involves = (s: Snapshot) => opts.taskId === undefined || s.task.id === opts.taskId;

    for (const s of snaps) {
      const target = baseTarget(projectForTask(ctx, s.task).cfg);
      if (!target || !involves(s) || isAncestor(cfg.repository, target.sha, s.base)) continue;
      const mergeBase = gitTry(cfg.repository, ['merge-base', target.sha, s.commit]);
      if (!mergeBase) continue;
      const files = intersect(s.files, changedFiles(cfg.repository, mergeBase, target.sha));
      if (files.length) out.push({ project: p.name, a: taskLabel(s.task.id), b: target.label, files, conflicts: mergeConflicts(cfg.repository, s.commit, target.sha) });
    }

    for (let i = 0; i < snaps.length; i++) {
      for (let j = i + 1; j < snaps.length; j++) {
        const a = snaps[i] as Snapshot;
        const b = snaps[j] as Snapshot;
        if (!involves(a) && !involves(b)) continue;
        if (baseOf(a.task) !== baseOf(b.task)) continue;
        if (ancestors(ctx, a.task.id).has(b.task.id) || ancestors(ctx, b.task.id).has(a.task.id)) continue;
        const files = intersect(a.files, b.files);
        if (!files.length) continue;
        const [x, y] = involves(b) && !involves(a) ? [b, a] : [a, b];
        out.push({ project: p.name, a: taskLabel(x.task.id), b: taskLabel(y.task.id), files, conflicts: mergeConflicts(cfg.repository, x.commit, y.commit) });
      }
    }
  }
  return out;
}

/** Called when a task becomes REVIEW_READY: records and announces real conflicts. Never throws. */
export function reportConflictsOnReview(ctx: OrcaContext, taskId: number): void {
  try {
    const found = findConflicts(ctx, { projectId: getTask(ctx.db, taskId).projectId, taskId }).filter(
      (o) => o.conflicts.length > 0,
    );
    if (!found.length) return;
    recordEvent(ctx.db, 'task.conflicts', { taskId, payload: { with: found.map((o) => ({ other: o.b, files: o.conflicts })) } });
    ctx.notify(`orca T${taskId}: merge conflicts`, `conflicts with ${found.map((o) => o.b).join(', ')} (orca conflicts)`);
  } catch (err) {
    recordEvent(ctx.db, 'task.conflicts_check_failed', { taskId, payload: { error: err instanceof Error ? err.message : String(err) } });
  }
}
