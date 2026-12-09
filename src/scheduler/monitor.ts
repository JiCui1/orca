// Watches live agent runs: liveness, timeouts, current activity, and
// recovery of runs/tasks left behind by a previous orca process.

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { recordEvent } from '../db/events.ts';
import { finishRun, heartbeatRun, listLiveRuns } from '../db/runs.ts';
import { blockTask, getTask, listTasks, updateTask } from '../db/tasks.ts';
import type { Run } from '../domain/types.ts';
import { isProcessAlive, stopProcessGroup } from '../supervisor/process.ts';
import type { OrcaContext } from './context.ts';
import { finalizeRun } from './finalize.ts';
import type { RunTracker } from './tracker.ts';

/** Reads the last `bytes` of a file (for activity parsing). */
export function readTail(path: string, bytes = 32_768): string {
  if (!existsSync(path)) return '';
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString('utf8');
}

export async function checkLiveRuns(ctx: OrcaContext, tracker: RunTracker): Promise<void> {
  const timeoutMs = ctx.settings.scheduler.agent_timeout_minutes * 60_000;
  for (const run of listLiveRuns(ctx.db)) {
    const exit = tracker.exitCode(run.id);
    const alive = exit === undefined && run.pid !== null && isProcessAlive(run.pid, run.processStart);
    if (!alive) {
      if (run.pid === null && tracker.busy.has(run.taskId)) continue; // still starting
      finalizeRun(ctx, run, exit);
      tracker.forget(run.id);
      continue;
    }
    if (Date.now() - Date.parse(run.startedAt) > timeoutMs) {
      await timeoutRun(ctx, run);
      continue;
    }
    heartbeatRun(ctx.db, run.id);
    const activity = ctx.runnerFor(run.agentType).describeActivity(readTail(run.logPath));
    if (activity) updateTask(ctx.db, run.taskId, { currentActivity: activity });
  }
}

async function timeoutRun(ctx: OrcaContext, run: Run): Promise<void> {
  if (run.pid !== null) await stopProcessGroup(run.pid, run.processStart);
  if (!finishRun(ctx.db, run.id, 'timed_out', { errorSummary: 'agent timeout' })) return;
  const minutes = ctx.settings.scheduler.agent_timeout_minutes;
  if (getTask(ctx.db, run.taskId).status === 'RUNNING') {
    blockTask(ctx.db, run.taskId, 'timeout', `agent ran longer than ${minutes} minutes and was stopped`);
    ctx.notify(`orca T${run.taskId} timed out`, `stopped after ${minutes} minutes`);
  }
}

/**
 * Tasks marked RUNNING with no live run and no work in flight in this
 * process were orphaned by a crash during workspace setup. Never relaunch
 * blindly: escalate to the human.
 */
export function recoverOrphanedTasks(ctx: OrcaContext, tracker: RunTracker): void {
  const live = new Set(listLiveRuns(ctx.db).map((r) => r.taskId));
  for (const task of listTasks(ctx.db, { statuses: ['RUNNING'] })) {
    if (live.has(task.id) || tracker.busy.has(task.id)) continue;
    blockTask(ctx.db, task.id, 'interrupted', 'orca stopped while preparing this task; check the worktree, then orca retry');
    recordEvent(ctx.db, 'task.recovered', { taskId: task.id, payload: { from: 'RUNNING' } });
  }
}
