// Runs verification for tasks in VERIFYING, one task per project at a time
// unless the project sets verification.exclusive: false (projects usually
// share one test database). Outcomes:
//   pass                     -> REVIEW_READY (records the verified tree hash; checks conflicts)
//   pass, reviewer found a criterion not met or a high concern, rounds left
//                            -> REPAIRING (agent checks the findings; tests + review again)
//   fail, repairs left       -> REPAIRING (agent resumed with the failures)
//   fail, no repairs left    -> BLOCKED repair_limit
//   mode manual, no OK yet   -> BLOCKED verify_manual (orca verify / orca skip-verify)
//   setup not confirmed etc. -> BLOCKED verify_unconfirmed
//   task created with "no tests" -> REVIEW_READY, marked unverified (like orca skip-verify)
// Before any of that, orca's fixed-rule checks look at the change itself
// (docs/verification.md): no changes, or tests skipped -> sent back to the
// agent like a failing test. Every task reaching review gets an evidence
// report (logs/T<id>/evidence.json) with a verdict.

import { taskLogDir } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { getProject } from '../db/projects.ts';
import { latestRun } from '../db/runs.ts';
import { abandonRunningVerifications } from '../db/verifications.ts';
import { blockTask, getTask, listTasks, transitionTask, updateTask } from '../db/tasks.ts';
import { verificationFeedback } from '../runners/prompt.ts';
import { VERDICT_WORDS, type Evidence } from '../verification/evidence.ts';
import { checkChange, integrityFeedback, recordEvidence, testRunSince } from '../verification/report.ts';
import { finalEvidence } from './evidence-step.ts';
import { planReviewStage } from './plan-review-step.ts';
import { reviewFixFeedback } from '../verification/review-fixes.ts';
import { preflight, runVerification } from '../verification/verify.ts';
import { workingTreeHash } from '../workspace/git.ts';
import { reportConflictsOnReview } from './conflicts.ts';
import { prepareTestDb } from './test-db-step.ts';
import { autoPreview } from '../actions/auto-preview.ts';
import { autoFinish } from '../actions/auto-finish.ts';
import { autoConfirmTests } from '../actions/test-autoconfirm.ts';
import type { Task } from '../domain/types.ts';
import { type OrcaContext, projectForTask } from './context.ts';
import { continuedFrom, nextStepOf } from './dependencies.ts';
import type { RunTracker } from './tracker.ts';

export function startPendingVerifications(ctx: OrcaContext, tracker: RunTracker): void {
  for (const task of listTasks(ctx.db, { statuses: ['VERIFYING'] })) {
    if (tracker.busy.has(task.id) || tracker.verifyingProjects.has(task.projectId)) continue;
    const exclusive = projectForTask(ctx, task).cfg.verification.exclusive;
    tracker.busy.add(task.id);
    if (exclusive) tracker.verifyingProjects.add(task.projectId);
    verifyTask(ctx, task.id, tracker)
      .catch((err: unknown) => {
        if (tracker.shuttingDown) return;
        blockTask(ctx.db, task.id, 'verify_unconfirmed', `verification error: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        tracker.busy.delete(task.id);
        if (exclusive) tracker.verifyingProjects.delete(task.projectId);
      });
  }
}

/**
 * Tasks waiting for you to confirm their project's test setup get one try at
 * orca confirming it itself (projects.auto_confirm_tests): back to VERIFYING,
 * where verifyTask runs the check. Once per task per scheduler start.
 */
export function retryUnconfirmed(ctx: OrcaContext, tracker: RunTracker): void {
  if (!ctx.settings.projects.auto_confirm_tests) return;
  for (const t of listTasks(ctx.db, { statuses: ['BLOCKED'] })) {
    if (t.blockedReason !== 'verify_unconfirmed' || tracker.autoConfirmTried.has(t.id)) continue;
    if (!/^(test setup not confirmed|verification config or test files changed)/.test(t.blockedDetail ?? '') || t.blockedDetail?.includes("orca didn't confirm it itself")) continue;
    tracker.autoConfirmTried.add(t.id);
    transitionTask(ctx.db, t.id, 'VERIFYING', { from: ['BLOCKED'], event: { retry: 'orca checks the test setup itself' } });
  }
}

async function verifyTask(ctx: OrcaContext, taskId: number, tracker: RunTracker): Promise<void> {
  const task = getTask(ctx.db, taskId);
  const project = projectForTask(ctx, task);
  const worktree = task.workspacePath;
  if (!worktree) throw new Error('task has no workspace');
  abandonRunningVerifications(ctx.db, taskId); // leftovers from a crashed orca

  const treeBefore = workingTreeHash(worktree);
  const change = checkChange(task);
  const stops = change?.findings.filter((f) => f.severity === 'stop') ?? [];
  if (stops.length) {
    // Nothing to test yet: the change itself shows the work isn't done.
    recordEvidence(ctx, task, treeBefore, { outcome: 'not_run', commands: [] }, change);
    recordEvent(ctx.db, 'verification.not_done', { taskId, payload: { checks: stops.map((f) => f.id) } });
    sendBack(ctx, task, integrityFeedback(stops), `orca's checks: ${stops.map((f) => f.title).join('; ')}`);
    return;
  }
  const timeoutMs = (project.cfg.verification.timeout_minutes ?? ctx.settings.scheduler.verification_timeout_minutes) * 60_000;
  if (task.skipTests) {
    const ev = await finalEvidence(ctx, task, project.cfg, treeBefore, change, { outcome: 'skipped_at_creation', commands: [] }, timeoutMs, tracker);
    if (ev === 'stopped') return;
    // The human asked for no test run when creating the task.
    transitionTask(ctx.db, taskId, 'REVIEW_READY', {
      from: ['VERIFYING'],
      patch: { verifiedTree: treeBefore, verificationSkipped: 1, verifyApprovedTree: null, currentActivity: null },
      event: { verificationSkipped: true, reason: 'task created without tests' },
    });
    if (!quietStep(ctx, taskId)) ctx.notify(`orca T${taskId} ready for review`, `not verified: you asked for no tests${verdictNote(ev)}${featureNote(ctx, taskId)}`);
    return;
  }
  const testDb = prepareTestDb(ctx, task, project.cfg, worktree);
  if (!testDb.ok) {
    blockTask(ctx.db, taskId, 'verify_unconfirmed', testDb.detail);
    ctx.notify(`orca T${taskId}: test database`, testDb.detail);
    return;
  }
  const approved = task.verifyApprovedTree !== null && task.verifyApprovedTree === treeBefore;
  let check = preflight(getProject(ctx.db, project.row.id), project.cfg, worktree, approved);
  if (!check.ok && check.needsConfirmation && ctx.settings.projects.auto_confirm_tests) {
    // Orca confirms the setup itself when its fixed rules (and the command reviewer) pass what the tests run.
    updateTask(ctx.db, taskId, { currentActivity: 'checking the test setup' });
    const auto = await autoConfirmTests(ctx, project.cfg.name);
    if (tracker.shuttingDown) return;
    if (auto.confirmed) {
      const fresh = projectForTask(ctx, getTask(ctx.db, taskId));
      project.cfg.verification = fresh.cfg.verification;
      check = preflight(getProject(ctx.db, project.row.id), project.cfg, worktree, approved);
    } else check = { ...check, detail: `${check.detail} (orca didn't confirm it itself: ${auto.why})` };
  }
  if (!check.ok) {
    blockTask(ctx.db, taskId, check.reason, check.detail);
    const title = check.reason === 'verify_manual' ? `orca T${taskId}: run tests?` : `orca T${taskId}: confirm tests`;
    ctx.notify(title, check.reason === 'verify_manual' ? `orca verify T${taskId} or orca skip-verify T${taskId}` : check.detail);
    return;
  }

  updateTask(ctx.db, taskId, { currentActivity: 'running verification' });
  recordEvent(ctx.db, 'verification.started', { taskId });
  const since = new Date().toISOString();
  const result = await runVerification({
    db: ctx.db,
    taskId,
    runId: latestRun(ctx.db, taskId)?.id ?? null,
    cfg: project.cfg,
    worktree,
    logDir: taskLogDir(ctx.paths, taskId),
    timeoutMs,
    changed: change ? change.diff.files.map((f) => f.path) : null,
  });
  // Orca is stopping and killed the commands: leave the task in VERIFYING
  // so the next scheduler start verifies it again from scratch.
  if (tracker.shuttingDown) return;

  if (result.passed) {
    // Verification itself may write files (caches, builds). Record the tree
    // as it was when verified; commit later requires the same source tree.
    recordEvent(ctx.db, 'verification.passed', { taskId });
    const tests = { ...testRunSince(ctx, taskId, since, 'passed'), flaky: result.flaky, ...(result.skipped.length ? { skipped: result.skipped } : {}) };
    const own = await finalEvidence(ctx, task, project.cfg, treeBefore, change, tests, timeoutMs, tracker);
    if (own === 'stopped') return;
    if (reviewFixRound(ctx, getTask(ctx.db, taskId), project.cfg.evidence.review_fixes, own)) return;
    // The plan's last task: one more review of the whole plan's code against its goal.
    const ev = await planReviewStage(ctx, getTask(ctx.db, taskId), project.cfg, treeBefore, own, tracker);
    if (ev === 'stopped' || ev === 'sent_back') return;
    transitionTask(ctx.db, taskId, 'REVIEW_READY', {
      from: ['VERIFYING'],
      patch: { verifiedTree: treeBefore, verificationSkipped: 0, verifyApprovedTree: null, currentActivity: null },
    });
    // A step of a bigger feature: the next step carries the work on; you review once, at the end.
    if (quietStep(ctx, taskId)) return;
    // Its work on the local site already, so the review card's "Try it" is one click.
    const preview = autoPreview(ctx, taskId);
    recordEvent(ctx.db, 'preview.auto', { taskId, payload: preview });
    ctx.notify(`orca T${taskId} ready for review`, `${task.title}${verdictNote(ev)}${featureNote(ctx, taskId)}${'url' in preview ? ` · on ${preview.url}` : ''}`);
    reportConflictsOnReview(ctx, taskId);
    // Personal projects that opted in: a plain "verified" task is committed, pushed and followed up by itself.
    const finished = await autoFinish(ctx, taskId).catch((err: unknown) => ({ skipped: `failed: ${err instanceof Error ? err.message : String(err)}` }));
    if ('skipped' in finished) recordEvent(ctx.db, 'finish.not_auto', { taskId, payload: finished });
    return;
  }

  recordEvent(ctx.db, 'verification.failed', { taskId, payload: { command: result.failures[0]?.command } });
  sendBack(ctx, task, verificationFeedback(result.failures), 'verification keeps failing');
}

const verdictNote = (ev: Evidence | null): string => (ev ? ` (${VERDICT_WORDS[ev.verdict]}${ev.review?.confidence !== undefined ? `, reviewer ${ev.review.confidence}/100 confident` : ''})` : '');

/** A step whose next step continues it: no notification, preview or automatic finish (recorded as step.passed). */
function quietStep(ctx: OrcaContext, taskId: number): boolean {
  const next = nextStepOf(ctx, getTask(ctx.db, taskId));
  if (!next) return false;
  recordEvent(ctx.db, 'step.passed', { taskId, payload: { next: next.id } });
  return true;
}

/** " · whole feature: T10, T11 and this" when earlier steps' work is in this review. */
function featureNote(ctx: OrcaContext, taskId: number): string {
  const steps = continuedFrom(ctx, taskId);
  return steps.length ? ` · whole feature: ${steps.map((t) => `T${t.id}`).join(', ')} and this` : '';
}

/** The reviewer found something real-looking: back to the agent to check and fix, `rounds` times at most. True when sent back. */
function reviewFixRound(ctx: OrcaContext, task: Task, rounds: number, ev: Evidence | null): boolean {
  if (task.reviewFixes >= rounds) return false;
  const conf = projectForTask(ctx, task).cfg.evidence.review_confidence;
  const feedback = reviewFixFeedback(ev?.review, ev?.criteria ?? [], { block: conf.block_below, note: conf.note_below });
  if (!feedback) return false;
  const round = task.reviewFixes + 1;
  transitionTask(ctx.db, task.id, 'REPAIRING', {
    from: ['VERIFYING'],
    patch: { reviewFixes: round, pendingFeedback: feedback, verifyApprovedTree: null, currentActivity: `reviewer's findings: agent checks them (round ${round}/${rounds})` },
    event: { reviewFix: round },
  });
  recordEvent(ctx.db, 'review.sent_back', { taskId: task.id, payload: { round, notMet: ev?.review?.criteria.filter((c) => c.verdict === 'not_met').length ?? 0, high: ev?.review?.concerns.filter((k) => k.severity === 'high').length ?? 0, confidence: ev?.review?.confidence ?? null } });
  return true;
}

/** Back to the agent with `feedback` (REPAIRING), or BLOCKED once the repair limit is reached. */
function sendBack(ctx: OrcaContext, task: Task, feedback: string, why: string): void {
  const taskId = task.id;
  updateTask(ctx.db, taskId, { verifyApprovedTree: null });
  const max = ctx.settings.scheduler.max_repair_attempts;
  if (task.repairAttempts >= max) {
    blockTask(ctx.db, taskId, 'repair_limit', `${why}, after ${max} repair attempts`);
    ctx.notify(`orca T${taskId} blocked`, `${why}; your call`);
    return;
  }
  transitionTask(ctx.db, taskId, 'REPAIRING', {
    from: ['VERIFYING'],
    patch: {
      repairAttempts: task.repairAttempts + 1,
      pendingFeedback: feedback,
      currentActivity: `repair ${task.repairAttempts + 1}/${max} queued`,
    },
  });
  recordEvent(ctx.db, 'repair.requested', { taskId, payload: { attempt: task.repairAttempts + 1 } });
}
