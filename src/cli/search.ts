// Task search for `orca task find` and the coordinator's orca_find_tasks:
// "did the button colour change on NEWS get done?"

import { loadProject } from '../actions/projects.ts';
import { searchTasks } from '../db/tasks.ts';
import type { TaskStatus } from '../domain/task-states.ts';
import { isTaskStatus } from '../domain/task-states.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { summarize, type TaskSummary } from './views.ts';

export interface FindOptions {
  text?: string;
  /** Project name or alias. */
  project?: string;
  status?: string;
  /** Only tasks updated in the last N days. */
  days?: number;
  limit?: number;
}

export type FoundTask = TaskSummary & { plan: string | null; createdAt: string; commit: string | null; pushedRef: string | null };

export function findTasks(ctx: OrcaContext, o: FindOptions): FoundTask[] {
  let statuses: TaskStatus[] | undefined;
  if (o.status) {
    const s = o.status.toUpperCase();
    if (!isTaskStatus(s)) throw new Error(`unknown status "${o.status}"`);
    statuses = [s];
  }
  const tasks = searchTasks(ctx.db, {
    text: o.text,
    projectIds: o.project ? [loadProject(ctx, o.project).row.id] : undefined,
    statuses,
    updatedSince: o.days ? new Date(Date.now() - o.days * 86_400_000).toISOString() : undefined,
    limit: Math.min(Math.max(o.limit ?? 20, 1), 200),
  });
  return tasks.map((t) => ({
    ...summarize(ctx, t),
    plan: t.planId ? `P${t.planId}` : null,
    createdAt: t.createdAt,
    commit: t.commitSha,
    pushedRef: t.pushedRef,
  }));
}
