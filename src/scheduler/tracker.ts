// In-memory bookkeeping for the current scheduler process only. The
// database stays the source of truth; this just remembers exit codes of
// children we spawned and which tasks have background work in flight.

export class RunTracker {
  /** Tasks with async work in progress in this process (starting, verifying). */
  readonly busy = new Set<number>();
  /** Tasks waiting on a test-setup confirmation that orca already tried to confirm itself (once per scheduler start). */
  readonly autoConfirmTried = new Set<number>();
  /** Projects currently running verification (one at a time per project). */
  readonly verifyingProjects = new Set<number>();
  /** Set when the scheduler is stopping: in-flight results are discarded, not acted on. */
  shuttingDown = false;
  /** When the janitor last ran (ms since epoch); 0 = run on the first tick. */
  lastJanitorAt = 0;
  /** When orca last looked at git for work done outside orca; 0 = on the first tick. */
  lastReconcileAt = 0;
  /** A reconcile pass (fetch + compare) is running. */
  reconciling = false;
  /** Autonomous intake (scheduler/intake-step.ts): when the last pass started, and whether one is running. */
  lastIntakeAt = 0;
  /** When orca last looked for what happened to finished work (outcome signals). */
  lastSignalsAt = 0;
  intakeRunning = false;
  /** The reviewer is looking at a refused command (scheduler/approval-review-step.ts). */
  reviewingApproval = false;
  private readonly exitCodes = new Map<number, number | null>();

  watch(runId: number, exited: Promise<number | null>): void {
    void exited.then((code) => this.exitCodes.set(runId, code));
  }

  /** Exit code if this process saw the child exit; undefined otherwise. */
  exitCode(runId: number): number | null | undefined {
    return this.exitCodes.get(runId);
  }

  forget(runId: number): void {
    this.exitCodes.delete(runId);
  }
}
