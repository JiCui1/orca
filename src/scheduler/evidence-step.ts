// The evidence a task carries into review (docs/verification.md): the
// criteria judged from the change, the before/after proof of test criteria
// (when tests ran), the independent reviewer, then the report and verdict.

import type { ProjectConfig } from '../config/project-config.ts';
import type { Task } from '../domain/types.ts';
import { taskCriteria } from '../verification/criteria.ts';
import { type Evidence, judgeCriteria, type TestRun } from '../verification/evidence.ts';
import { type ChangeCheck, recordEvidence } from '../verification/report.ts';
import { uiNotRun } from '../verification/ui-coverage.ts';
import type { OrcaContext } from './context.ts';
import { proveTestCriteria } from './proof-step.ts';
import { reviewChange } from './review-step.ts';
import { runScreenshots } from './screenshot-step.ts';
import { runSmokeChecks } from './smoke-step.ts';
import type { RunTracker } from './tracker.ts';

/** Builds and records the report. 'stopped' when orca is shutting down meanwhile (verify again on restart). */
export async function finalEvidence(
  ctx: OrcaContext,
  task: Task,
  cfg: ProjectConfig,
  tree: string,
  change: ChangeCheck | null,
  tests: TestRun,
  timeoutMs: number,
  tracker: RunTracker,
): Promise<Evidence | null | 'stopped'> {
  if (!change) return recordEvidence(ctx, task, tree, tests, change);
  const judged = judgeCriteria(taskCriteria(task), change.diff, tests);
  const proved = tests.outcome === 'passed' ? await proveTestCriteria(ctx, task, cfg, change, judged, timeoutMs, tracker) : null;
  if (tracker.shuttingDown) return 'stopped';
  // Smoke checks run only after the tests passed (they share the tests' safety gate).
  const smoked = tests.outcome === 'passed' && task.workspacePath ? await runSmokeChecks(ctx, task, cfg, task.workspacePath, proved?.criteria ?? judged, tracker) : null;
  if (tracker.shuttingDown) return 'stopped';
  const shot = tests.outcome === 'passed' ? await runScreenshots(ctx, task, cfg, change.diff.files.map((f) => f.path), smoked?.criteria ?? proved?.criteria ?? judged, tracker) : null;
  if (tracker.shuttingDown) return 'stopped';
  const criteria = shot?.criteria ?? smoked?.criteria ?? proved?.criteria ?? judged;
  const reviewed = await reviewChange(ctx, task, cfg, change, criteria, tests, proved?.proof, tracker);
  if (tracker.shuttingDown) return 'stopped';
  // A frontend change nothing built or ran: a note, so it can't read as plain "verified".
  const ui = uiNotRun(change.diff.files.map((f) => f.path), tests, smoked?.smoke, shot?.screenshots);
  return recordEvidence(ctx, task, tree, tests, change, {
    criteria: reviewed?.criteria ?? criteria,
    proof: proved?.proof,
    smoke: smoked?.smoke,
    screenshots: shot?.screenshots,
    findings: ui ? [...(reviewed?.findings ?? change.findings), ui] : reviewed?.findings,
    review: reviewed?.review,
  });
}
