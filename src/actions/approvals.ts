// Human decisions on commands the agent was not allowed to run.
// Approved commands are run by orca itself (deterministically, in the task
// worktree, with the project's test env), then the agent is resumed with
// the results once every pending command for the task is decided.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskLogDir } from '../config/paths.ts';
import { approvalsForRun, decideApproval, getApproval, listApprovals } from '../db/approvals.ts';
import { recordEvent } from '../db/events.ts';
import { addCommandRule, getProject } from '../db/projects.ts';
import { getTask, transitionTask } from '../db/tasks.ts';
import type { Approval } from '../domain/types.ts';
import { workspaceEnv } from '../runners/env.ts';
import { prepareTestDb } from '../scheduler/test-db-step.ts';
import { projectEnv } from '../workspace/node-version.ts';
import { approvalFeedback, tailText } from '../runners/prompt.ts';
import { type OrcaContext, projectForTask } from '../scheduler/context.ts';
import { runLogged } from '../supervisor/process.ts';
import { similarPatterns } from '../policy/similar-rule.ts';
import { matchesPattern } from '../policy/command-policy.ts';
import { preflight } from '../verification/verify.ts';

/** Commands that may touch a database or run the test suite. */
const TOUCHES_TESTS_OR_DB = /\b(artisan|phpunit|pest|migrate|db:|seed|vitest|jest|npm (run )?test|pnpm test|yarn test)\b/;

export interface ApprovalResult {
  approval: Approval;
  exitCode: number | null;
  logPath: string;
  resumed: boolean;
}

/**
 * If the command may run tests or touch a database and orca can't vouch
 * for the test setup, the reason; null otherwise. The CLI shows it and
 * asks the human before passing `testsOk`.
 */
export function testCommandRisk(ctx: OrcaContext, id: number): { detail: string; overridable: boolean } | null {
  const approval = getApproval(ctx.db, id);
  if (!TOUCHES_TESTS_OR_DB.test(approval.command)) return null;
  const task = getTask(ctx.db, approval.taskId);
  if (!task.workspacePath) return null;
  const project = projectForTask(ctx, task);
  const check = preflight(project.row, project.cfg, task.workspacePath);
  if (check.ok) return null;
  return { detail: check.detail, overridable: !check.tampered };
}

export async function approveCommand(
  ctx: OrcaContext,
  id: number,
  opts: {
    always?: boolean;
    /** Also allow similar commands (same program + subcommand) for this project from now on. */
    similar?: boolean;
    /** The human accepted the test/DB risk shown by testCommandRisk. */
    testsOk?: boolean;
  } = {},
): Promise<ApprovalResult> {
  const approval = getApproval(ctx.db, id);
  if (approval.status !== 'pending') throw new Error(`A${id} was already ${approval.status}`);
  const task = getTask(ctx.db, approval.taskId);
  if (task.status !== 'NEEDS_APPROVAL') throw new Error(`T${task.id} is ${task.status}, not NEEDS_APPROVAL`);
  if (!task.workspacePath) throw new Error(`T${task.id} has no workspace`);
  const project = projectForTask(ctx, task);

  const patterns = opts.similar ? similarPatterns(approval.command) : null;
  if (opts.similar && !patterns) throw new Error(`"${approval.command}" can't be generalized safely; approve it on its own`);

  // A test/DB command: make sure of the test database first (and ask Laravel); never overridable when it says unsafe.
  if (TOUCHES_TESTS_OR_DB.test(approval.command)) {
    const testDb = prepareTestDb(ctx, task, project.cfg, task.workspacePath);
    if (!testDb.ok && (testDb.unsafe || !opts.testsOk)) throw new Error(`refusing to run a test/database command: ${testDb.detail}${testDb.unsafe ? '' : ' (run it anyway with --tests-ok if you accept that)'}`);
  }
  const risk = testCommandRisk(ctx, id);
  if (risk && (!opts.testsOk || !risk.overridable)) {
    const hint = risk.overridable ? ' (run it anyway with --tests-ok if you accept that)' : '';
    throw new Error(`refusing to run a test/database command: ${risk.detail}${hint}`);
  }

  const logPath = join(taskLogDir(ctx.paths, task.id), 'approvals', `A${id}.log`);
  const res = await runLogged(
    { cmd: approval.command, args: [], cwd: task.workspacePath, env: workspaceEnv(projectEnv(project.cfg)), shell: true },
    logPath,
    30 * 60_000,
  );
  decideApproval(ctx.db, id, 'approved', { exitCode: res.exitCode, logPath });
  const projectId = getProject(ctx.db, task.projectId).id;
  if (opts.always) addCommandRule(ctx.db, projectId, approval.command);
  for (const p of patterns ?? []) addCommandRule(ctx.db, projectId, p);
  recordEvent(ctx.db, 'approval.approved', {
    taskId: task.id,
    payload: { approval: id, command: approval.command, exitCode: res.exitCode, always: Boolean(opts.always), similar: patterns },
  });
  const resumed = resumeIfAllDecided(ctx, task.id);
  return { approval: getApproval(ctx.db, id), exitCode: res.exitCode, logPath, resumed };
}

/**
 * After "allow similar": the other pending commands of the same project
 * the new patterns cover (every part of a chain must match), so the panel
 * can run them in the same go (each still goes through approveCommand's
 * test/DB check).
 */
export function pendingCoveredBy(ctx: OrcaContext, projectId: number, patterns: readonly string[]): Approval[] {
  return listApprovals(ctx.db, { pendingOnly: true }).filter((a) => {
    if (getTask(ctx.db, a.taskId).projectId !== projectId) return false;
    const parts = a.command.split(/&&|\|\||;|\|/).map((p) => p.trim()).filter(Boolean);
    return parts.length > 0 && parts.every((part) => patterns.some((p) => matchesPattern(part, p)));
  });
}

export function denyCommand(ctx: OrcaContext, id: number, reason?: string): boolean {
  const approval = getApproval(ctx.db, id);
  if (!decideApproval(ctx.db, id, 'denied')) throw new Error(`A${id} was already ${approval.status}`);
  recordEvent(ctx.db, 'approval.denied', { taskId: approval.taskId, payload: { approval: id, command: approval.command, reason } });
  return resumeIfAllDecided(ctx, approval.taskId);
}

/** When no approvals are pending, queue the agent to resume with the results. */
function resumeIfAllDecided(ctx: OrcaContext, taskId: number): boolean {
  if (listApprovals(ctx.db, { taskId, pendingOnly: true }).length > 0) return false;
  const task = getTask(ctx.db, taskId);
  if (task.status !== 'NEEDS_APPROVAL') return false;
  const lastRunId = listApprovals(ctx.db, { taskId }).at(-1)?.runId;
  const decided = lastRunId === undefined ? [] : approvalsForRun(ctx.db, lastRunId);
  const outputs = new Map<number, string>();
  for (const a of decided) {
    if (a.resultLogPath) outputs.set(a.id, tailText(readFileSync(a.resultLogPath, 'utf8'), 3000));
  }
  return transitionTask(ctx.db, taskId, 'READY', {
    from: ['NEEDS_APPROVAL'],
    patch: { pendingFeedback: approvalFeedback(decided, outputs) },
  });
}
