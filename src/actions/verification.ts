// Human decisions about running tests for one task:
//   orca verify T12       run the verification commands once, for exactly
//                         the code in the worktree now (any test DB risk is
//                         the human's call, after seeing the report)
//   orca skip-verify T12  send the task to review without running tests
// Both apply to tasks BLOCKED with verify_manual or verify_unconfirmed.

import { existsSync } from 'node:fs';
import { recordEvidence } from '../verification/report.ts';
import { commandToString } from '../config/project-config.ts';
import { recordEvent } from '../db/events.ts';
import { getTask, transitionTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { detectWorktreeTestDatabase, type TestDbReport, usesDevDatabase } from '../verification/test-db.ts';
import { testFilesTampered } from '../verification/verify.ts';
import { workingTreeHash } from '../workspace/git.ts';

const VERIFY_BLOCKS = ['verify_manual', 'verify_unconfirmed'];

function requireVerifyBlock(task: Task): string {
  if (task.status !== 'BLOCKED' || !VERIFY_BLOCKS.includes(task.blockedReason ?? '')) {
    const why = task.status === 'BLOCKED' ? `BLOCKED (${task.blockedReason})` : task.status;
    throw new Error(`T${task.id} is ${why}; this only applies to tasks waiting on a test decision (verify_manual / verify_unconfirmed)`);
  }
  if (!task.workspacePath) throw new Error(`T${task.id} has no workspace`);
  return task.workspacePath;
}

export interface VerifyPlan {
  commands: string[];
  env: Record<string, string>;
  report: TestDbReport;
  /** Tests resolve to the development database: the human must type its name to proceed. */
  devDatabase: string | null;
}

/** What `orca verify` shows before asking. */
export function verificationPlan(ctx: OrcaContext, id: number): VerifyPlan {
  const task = getTask(ctx.db, id);
  const ws = requireVerifyBlock(task);
  const { cfg } = projectForTask(ctx, task);
  const report = detectWorktreeTestDatabase(cfg.repository, ws, cfg.verification.env);
  return {
    commands: cfg.verification.commands.map(commandToString),
    env: cfg.verification.env,
    report,
    devDatabase: usesDevDatabase(report) ? report.testDatabase : null,
  };
}

/** Approves one verification run for the current worktree contents; the scheduler runs it. */
export function approveVerification(ctx: OrcaContext, id: number): void {
  const task = getTask(ctx.db, id);
  const ws = requireVerifyBlock(task);
  const { cfg } = projectForTask(ctx, task);
  if (testFilesTampered(cfg, ws)) {
    throw new Error(`the agent changed test environment files (${cfg.verification.watch_files.join(', ')}); review them (orca diff T${id}) first`);
  }
  const tree = workingTreeHash(ws);
  const ok = transitionTask(ctx.db, id, 'VERIFYING', {
    from: ['BLOCKED'],
    patch: { verifyApprovedTree: tree, currentActivity: 'waiting to verify (approved by you)' },
    event: { verificationApproved: true },
  });
  if (!ok) throw new Error(`T${id} changed state meanwhile; check orca task show T${id}`);
  recordEvent(ctx.db, 'verification.approved', { taskId: id, payload: { tree } });
}

/** Moves the task to review without running tests; it is shown as unverified. */
export function skipVerification(ctx: OrcaContext, id: number, reason?: string): void {
  const task = getTask(ctx.db, id);
  const ws = requireVerifyBlock(task);
  const tree = workingTreeHash(ws);
  recordEvidence(ctx, task, tree, { outcome: 'skipped_by_you', commands: [] });
  const ok = transitionTask(ctx.db, id, 'REVIEW_READY', {
    from: ['BLOCKED'],
    patch: { verifiedTree: tree, verificationSkipped: 1, verifyApprovedTree: null, currentActivity: null },
    event: { verificationSkipped: true },
  });
  if (!ok) throw new Error(`T${id} changed state meanwhile; check orca task show T${id}`);
  recordEvent(ctx.db, 'verification.skipped', { taskId: id, payload: { reason: reason ?? null } });
}

/**
 * `orca recheck`: you changed a task in review after its evidence report;
 * run verification (and the evidence checks) again on the code as it is
 * now. Your OK covers this exact tree only, as with orca verify.
 */
export function recheckTask(ctx: OrcaContext, id: number): void {
  const task = getTask(ctx.db, id);
  if (task.status !== 'REVIEW_READY') throw new Error(`T${id} is ${task.status}; only tasks in review can be checked again`);
  const ws = task.workspacePath;
  if (!ws || !existsSync(ws)) throw new Error(`T${id} has no worktree`);
  const { cfg } = projectForTask(ctx, task);
  if (testFilesTampered(cfg, ws)) throw new Error(`test environment files (${cfg.verification.watch_files.join(', ')}) changed in the worktree; review them first`);
  const tree = workingTreeHash(ws);
  const ok = transitionTask(ctx.db, id, 'VERIFYING', {
    from: ['REVIEW_READY'],
    patch: { verifyApprovedTree: tree, verificationSkipped: 0, notice: null, currentActivity: 'waiting to verify (re-check you asked for)' },
    event: { recheck: true },
  });
  if (!ok) throw new Error(`T${id} changed state meanwhile; check orca task show T${id}`);
  recordEvent(ctx.db, 'verification.recheck', { taskId: id, payload: { tree } });
}
