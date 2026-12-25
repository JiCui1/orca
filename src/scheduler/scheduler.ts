// The scheduler loop. Each tick, in order:
//   1. check live agent runs (finish, timeout, activity)
//   2. promote QUEUED tasks whose dependencies are committed
//   3. start verification for VERIFYING tasks
//   4. dispatch READY/REPAIRING tasks into free slots, if the machine has
//      room (admission.ts) and the task's agent is not paused
//   (every 10 minutes) janitor: clean up finished tasks (janitor.ts)
//   (every 5 minutes, in the background) notice what you did outside orca:
//     pushed, merged, committed or edited by hand (reconcile.ts)
// On stop: in-flight commands are killed, then one last janitor pass runs so
// nothing that is already due for removal is left on disk.
// Everything is driven by database state, so a restarted scheduler picks
// up exactly where the last one stopped. Agent processes keep running
// while orca is down and are re-adopted by pid on the next start.

import { recordEvent } from '../db/events.ts';
import { admit, clearHold } from './admission.ts';
import { JANITOR_INTERVAL_MS, runJanitor } from './janitor.ts';
import { stopActiveCommands } from '../supervisor/process.ts';
import type { OrcaContext } from './context.ts';
import { promoteQueued } from './dependencies.ts';
import { dispatch, pickTasks } from './dispatch.ts';
import { acquireLock } from './lock.ts';
import { checkLiveRuns, recoverOrphanedTasks } from './monitor.ts';
import { maybeReconcile } from './reconcile.ts';
import { codeVersion } from './code-version.ts';
import { endAutoPreviews } from '../actions/auto-preview.ts';
import { maybeIntake } from './intake-step.ts';
import { autoResumeAgents } from '../actions/agents.ts';
import { maybeReviewApprovals } from './approval-review-step.ts';
import { RunTracker } from './tracker.ts';
import { retryUnconfirmed, startPendingVerifications } from './verify-step.ts';
import { maybeDetectSignals } from './signals-step.ts';

export class Scheduler {
  readonly tracker = new RunTracker();
  private stopped = false;
  private readonly ctx: OrcaContext;

  constructor(ctx: OrcaContext) {
    this.ctx = ctx;
  }

  /** Call once at startup, before the first tick. */
  recover(): void {
    recoverOrphanedTasks(this.ctx, this.tracker);
  }

  async tick(): Promise<void> {
    await checkLiveRuns(this.ctx, this.tracker);
    autoResumeAgents(this.ctx);
    promoteQueued(this.ctx);
    if (Date.now() - this.tracker.lastJanitorAt >= JANITOR_INTERVAL_MS) {
      this.tracker.lastJanitorAt = Date.now();
      runJanitor(this.ctx, this.tracker);
    }
    maybeReconcile(this.ctx, this.tracker);
    endAutoPreviews(this.ctx);
    maybeIntake(this.ctx, this.tracker);
    maybeDetectSignals(this.ctx, this.tracker);
    maybeReviewApprovals(this.ctx, this.tracker);
    retryUnconfirmed(this.ctx, this.tracker);
    startPendingVerifications(this.ctx, this.tracker);
    const picked = pickTasks(this.ctx);
    if (!picked.length) return clearHold(this.ctx);
    if (!admit(this.ctx)) return;
    for (const task of picked) dispatch(this.ctx, task, this.tracker);
  }

  /** True while any background work (setup, verification) is in flight. */
  isBusy(): boolean {
    return this.tracker.busy.size > 0;
  }

  stop(): void {
    this.stopped = true;
  }

  /** Set when orca's code or settings changed under the running scheduler (code-version.ts): the caller starts a fresh one. */
  restartRequested = false;
  /** How often to look for changed code or settings (tests shorten it). */
  restartCheckMs = 30_000;

  /** Kills in-flight verification/setup commands and waits briefly for bookkeeping. */
  async shutdown(): Promise<void> {
    this.tracker.shuttingDown = true;
    await stopActiveCommands();
    const deadline = Date.now() + 15_000;
    while (this.isBusy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  }

  /** Last janitor pass on the way out. Never throws: stopping must always work. */
  private finalCleanup(log: (msg: string) => void): void {
    try {
      const r = runJanitor(this.ctx, this.tracker);
      const n = r.removedWorktrees.length + r.removedLogs.length + r.removedTemp.length;
      if (n) log(`orca: cleaned up ${r.removedWorktrees.length} worktree(s), ${r.removedLogs.length} log folder(s), ${r.removedTemp.length} partial copies`);
      for (const e of r.errors) log(`orca: cleanup failed: ${e}`);
    } catch (err) {
      log(`orca: cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Runs until stop() or SIGINT/SIGTERM. Agents keep running after orca exits. */
  async runForever(log: (msg: string) => void = console.log): Promise<void> {
    const release = acquireLock(this.ctx.paths.lockFile);
    const onSignal = () => {
      log('orca: stopping scheduler (agents keep running; they are re-adopted on next start)');
      this.stop();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    recordEvent(this.ctx.db, 'scheduler.started', { payload: { pid: process.pid } });
    try {
      this.recover();
      const intervalMs = this.ctx.settings.scheduler.tick_seconds * 1000;
      const started = codeVersion(this.ctx.paths.settings);
      let lastCheck = Date.now();
      while (!this.stopped) {
        try {
          await this.tick();
        } catch (err) {
          log(`orca: tick error: ${err instanceof Error ? err.message : String(err)}`);
        }
        // Stale code or settings: stop at a quiet moment so a fresh scheduler takes over.
        if (Date.now() - lastCheck > this.restartCheckMs) {
          lastCheck = Date.now();
          if (!this.isBusy() && codeVersion(this.ctx.paths.settings) !== started) {
            log('orca: code or settings changed; restarting the scheduler to use them (agents keep running)');
            recordEvent(this.ctx.db, 'scheduler.restart', { payload: { pid: process.pid } });
            this.restartRequested = true;
            this.stop();
          }
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    } finally {
      await this.shutdown();
      this.finalCleanup(log);
      clearHold(this.ctx);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      recordEvent(this.ctx.db, 'scheduler.stopped', { payload: { pid: process.pid } });
      release();
    }
  }
}
