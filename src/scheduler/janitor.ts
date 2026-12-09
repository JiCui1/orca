// Automatic cleanup, run by the scheduler every few minutes. Only touches
// FINISHED tasks (PUSHED, CANCELED, FAILED) that have no live run, so it can
// never pull a worktree from under an agent. Limits come from settings
// `cleanup.*` (0 disables each):
//   PUSHED,          remove_pushed_after_hours  -> worktree removed (work is on the remote)
//   CANCELED/FAILED, remove_abandoned_after_days -> changes saved as final.patch, worktree removed
//   main-checkout tasks: released (not removed) after remove_pushed_after_hours
//     whatever the status; leftovers are stashed (pushed ones are released at push)
//   DONE main-checkout tasks with a commit (pushed or merged outside orca):
//     released right away; their work is in the commit
//   any finished,    keep_logs_days              -> logs (and final.patch) deleted
// Plus leftovers of interrupted directory copies (*.orca-copying).
// Unfinished work (review, blocked, approvals) and DONE work (never
// committed) are never removed: stale
// tasks are only flagged in the inbox.

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { releaseWorkspace } from '../actions/cleanup.ts';
import { taskLogDir } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { listRuns } from '../db/runs.ts';
import { listTasks } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import type { OrcaContext } from './context.ts';
import type { RunTracker } from './tracker.ts';

export const JANITOR_INTERVAL_MS = 10 * 60_000;

export interface JanitorReport {
  removedWorktrees: number[];
  removedLogs: number[];
  removedTemp: string[];
  errors: string[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function idleMs(task: Task, nowMs: number): number {
  return nowMs - Date.parse(task.updatedAt);
}

function hasLiveRun(ctx: OrcaContext, taskId: number): boolean {
  return listRuns(ctx.db, taskId).some((r) => r.status === 'running');
}

export function runJanitor(ctx: OrcaContext, tracker: RunTracker | null = null, nowMs = Date.now()): JanitorReport {
  const c = ctx.settings.cleanup;
  const report: JanitorReport = { removedWorktrees: [], removedLogs: [], removedTemp: [], errors: [] };
  const finished = listTasks(ctx.db, { statuses: ['PUSHED', 'CANCELED', 'FAILED'] });

  for (const t of finished) {
    if (!t.workspacePath || tracker?.busy.has(t.id) || hasLiveRun(ctx, t.id)) continue;
    // A task holding the main checkout gives it back sooner: the human needs it.
    const short = t.status === 'PUSHED' || t.homeBranch !== null;
    const limitMs = short ? c.remove_pushed_after_hours * HOUR : c.remove_abandoned_after_days * DAY;
    if (limitMs === 0 || idleMs(t, nowMs) < limitMs) continue;
    try {
      releaseWorkspace(ctx, t.id, t.status === 'PUSHED' ? 'janitor: pushed' : 'janitor: abandoned');
      report.removedWorktrees.push(t.id);
    } catch (err) {
      report.errors.push(`T${t.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Done and committed, still holding your checkout: nothing left in it that isn't in the commit.
  for (const t of listTasks(ctx.db, { statuses: ['DONE'] })) {
    if (!t.commitSha || !t.homeBranch || !t.workspacePath || tracker?.busy.has(t.id) || hasLiveRun(ctx, t.id)) continue;
    try {
      releaseWorkspace(ctx, t.id, 'janitor: done and committed');
      report.removedWorktrees.push(t.id);
    } catch (err) {
      report.errors.push(`T${t.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (c.keep_logs_days > 0) {
    for (const t of finished) {
      const dir = taskLogDir(ctx.paths, t.id);
      if (t.workspacePath || idleMs(t, nowMs) < c.keep_logs_days * DAY || !existsSync(dir)) continue;
      rmSync(dir, { recursive: true, force: true });
      report.removedLogs.push(t.id);
    }
  }

  // Interrupted directory copies: <workspace_root>/<project>/T<id>/<dir>.orca-copying
  const busy = new Set(tracker?.busy ?? []);
  const root = ctx.settings.workspace_root;
  for (const project of existsSync(root) ? readdirSync(root) : []) {
    const projectDir = join(root, project);
    for (const tdir of safeList(projectDir)) {
      const id = Number(/^T(\d+)$/.exec(tdir)?.[1]);
      if (!id || busy.has(id)) continue;
      for (const entry of safeList(join(projectDir, tdir))) {
        if (!entry.endsWith('.orca-copying')) continue;
        const path = join(projectDir, tdir, entry);
        rmSync(path, { recursive: true, force: true });
        report.removedTemp.push(path);
      }
    }
  }

  if (report.removedWorktrees.length || report.removedLogs.length || report.removedTemp.length || report.errors.length) {
    recordEvent(ctx.db, 'janitor.ran', { payload: { ...report } });
  }
  return report;
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
