// Dependency handling.
//
// One dependency (the usual "do this, then that" of one feature): the
// dependent becomes READY once the dependency's tests passed or you skipped
// them (REVIEW_READY), or you marked it done or committed it. It then CONTINUES in the
// dependency's worktree and branch, on top of its (uncommitted) work, and
// the dependency becomes CONTINUED. You commit and push the feature once, at
// the end, from the last task. See continuationOf / prepareWorkspace.
//
// Several dependencies can't share one worktree: the dependent waits until
// every one is COMMITTED or PUSHED, and its new worktree starts from their
// commits (merged; see startPointsFor).
//
// A dependency that was itself continued by another task stands for that
// task (T6 on T4, T4 continued in T5: T6 waits for T5). A FAILED or
// CANCELED dependency blocks the dependent (dependency_failed).

import { existsSync } from 'node:fs';
import { listDependencies, listDependents } from '../db/dependencies.ts';
import { blockTask, getTask, listTasks, transitionTask } from '../db/tasks.ts';
import { DEPENDENCY_DONE, type TaskStatus } from '../domain/task-states.ts';
import type { Task } from '../domain/types.ts';
import { resolveBaseRef } from '../workspace/git.ts';
import { type OrcaContext, projectForTask } from './context.ts';

export type DependencyState = { kind: 'ready' } | { kind: 'waiting' } | { kind: 'failed'; detail: string };

/** States in which a single dependency's work can be continued. */
const CONTINUABLE: readonly TaskStatus[] = ['REVIEW_READY', 'DONE', 'COMMITTED'];

/** The task that now holds `id`'s work (follows CONTINUED to the task that carries it on). */
export function holderOf(ctx: OrcaContext, id: number): Task {
  let t = getTask(ctx.db, id);
  for (let i = 0; t.status === 'CONTINUED' && t.continuedIn !== null && i < 100; i++) t = getTask(ctx.db, t.continuedIn);
  return t;
}

/** The task's dependencies, each resolved to the task holding its work now. */
export function resolvedDependencies(ctx: OrcaContext, task: Task): Task[] {
  const seen = new Map<number, Task>();
  for (const id of listDependencies(ctx.db, task.id)) {
    const h = holderOf(ctx, id);
    if (h.id !== task.id) seen.set(h.id, h);
  }
  return [...seen.values()];
}

export function dependencyState(ctx: OrcaContext, task: Task): DependencyState {
  const deps = resolvedDependencies(ctx, task);
  const failed = deps.filter((d) => d.status === 'FAILED' || d.status === 'CANCELED');
  if (failed.length) {
    return { kind: 'failed', detail: failed.map((d) => `T${d.id} is ${d.status}`).join(', ') };
  }
  const only = deps.length === 1 ? deps[0] : undefined;
  if (only && CONTINUABLE.includes(only.status)) return { kind: 'ready' };
  // DONE after a commit: you pushed or merged it yourself.
  const finished = (d: Task) => DEPENDENCY_DONE.includes(d.status) || (d.status === 'DONE' && d.commitSha !== null);
  return deps.every(finished) ? { kind: 'ready' } : { kind: 'waiting' };
}

/** What a QUEUED task waits for, in words. */
export function waitingFor(ctx: OrcaContext, task: Task): string {
  const deps = resolvedDependencies(ctx, task);
  const ids = deps.map((d) => `T${d.id}`).join(', ');
  return deps.length === 1 ? `waiting for ${ids}: its tests to pass (or you skip them)` : `waiting for ${ids} to be committed`;
}

/**
 * The dependency whose worktree and branch this task continues in, or null
 * (no single dependency, or its work is no longer in a workspace).
 */
export function continuationOf(ctx: OrcaContext, task: Task): Task | null {
  // The next PR never shares the earlier PR's worktree (scheduler/stack.ts).
  if (task.startRef || task.stackedOn) return null;
  const deps = resolvedDependencies(ctx, task);
  const only = deps.length === 1 ? deps[0] : undefined;
  if (!only || !CONTINUABLE.includes(only.status) || !only.workspacePath || !existsSync(only.workspacePath)) return null;
  return only;
}

/** Tasks whose work `id` carries on (they are CONTINUED in it), oldest first, through chains. */
export function continuedFrom(ctx: OrcaContext, id: number): Task[] {
  const direct = listTasks(ctx.db, { statuses: ['CONTINUED'] }).filter((t) => t.continuedIn === id);
  return direct.flatMap((t) => [...continuedFrom(ctx, t.id), t]);
}

/**
 * The later step of the same feature that will carry this task's work on
 * (its only dependency, same PR), or null. A task with a next step is a
 * step, not a review point: you review the feature once, at its last step
 * (whose diff holds every step's work). Fan-in dependents (several
 * dependencies) and next-PR tasks wait for your commit, so they don't count.
 */
export function nextStepOf(ctx: OrcaContext, task: Task): Task | null {
  for (const id of [task.id, ...continuedFrom(ctx, task.id).map((t) => t.id)]) {
    for (const d of listDependents(ctx.db, id)) {
      const t = getTask(ctx.db, d);
      if ((t.status !== 'QUEUED' && t.status !== 'READY') || t.startRef || t.stackedOn) continue;
      const deps = resolvedDependencies(ctx, t);
      if (deps.length === 1 && deps[0]!.id === task.id) return t;
    }
  }
  return null;
}

/** Moves QUEUED tasks forward. Called every scheduler tick. */
export function promoteQueued(ctx: OrcaContext): void {
  for (const task of listTasks(ctx.db, { statuses: ['QUEUED'] })) {
    const state = dependencyState(ctx, task);
    if (state.kind === 'ready') {
      transitionTask(ctx.db, task.id, 'READY', { from: ['QUEUED'], event: { dependencies: 'done' } });
    } else if (state.kind === 'failed') {
      blockTask(ctx.db, task.id, 'dependency_failed', `${state.detail}; fix or cancel it, then orca retry T${task.id}`);
      ctx.notify(`orca T${task.id} blocked`, `dependency failed: ${state.detail}`);
    }
  }
}

/** Commits a new worktree for the task should start from (empty = project base branch). */
export function startPointsFor(ctx: OrcaContext, task: Task): string[] {
  if (task.startRef) {
    // Continuing earlier work: the newest of the local and remote-tracking branch.
    const { cfg } = projectForTask(ctx, task);
    const ref = resolveBaseRef(cfg.repository, task.startRef, cfg.remote);
    if (!ref) throw new Error(`start branch ${task.startRef} no longer exists in ${cfg.repository}`);
    return [ref.sha];
  }
  return resolvedDependencies(ctx, task).map((dep) => {
    if (!dep.commitSha) throw new Error(`dependency T${dep.id} has no commit yet`);
    return dep.commitSha;
  });
}
