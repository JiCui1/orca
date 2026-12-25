// Task actions: create, retry/switch agent, cancel, reject with feedback.

import { recordEvent } from '../db/events.ts';
import { finishRun, listRuns } from '../db/runs.ts';
import { getTask, insertTask, transitionTask } from '../db/tasks.ts';
import { TERMINAL } from '../domain/task-states.ts';
import type { AgentType, Task } from '../domain/types.ts';
import { humanFeedback } from '../runners/prompt.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { stopProcessGroup } from '../supervisor/process.ts';
import { gitTry, statusPorcelain } from '../workspace/git.ts';
import { type Criterion, criteriaColumns } from '../verification/criteria.ts';
import { checkSpec, enforceSpec } from '../verification/spec-check.ts';
import { loadProject } from './projects.ts';
import { recordOutcome } from './track-record.ts';
import { proposeLesson } from './playbook.ts';
import { markTriaged } from './triage.ts';
import { type BranchChoice, checkTaskBranches, directChoice, nameTaskBranch, worksOnBase } from './task-branches.ts';

export function createTask(
  ctx: OrcaContext,
  opts: {
    project: string;
    title: string;
    description?: string;
    criteria?: string;
    priority?: number;
    agent?: AgentType;
    /** Task ids this task builds on; it starts from their commits once they are committed. */
    dependsOn?: number[];
    /** Go to review without running tests (only when the human asks). */
    skipTests?: boolean;
    /** Acceptance criteria with how each is checked (docs/verification.md). */
    checks?: Criterion[];
    /** Path globs the change should stay inside. */
    scope?: string[];
    /** The tracker item this task was delegated from (triage), e.g. ACME-412. */
    ticket?: string;
    /** Starts the next PR after its single dependency's (scheduler/stack.ts). */
    nextPr?: boolean;
  } & BranchChoice,
): Task & { specWarnings: string[] } {
  const { row, cfg } = loadProject(ctx, opts.project);
  if (opts.startFrom && opts.dependsOn?.length) throw new Error('a task starts either from a branch or from its dependencies, not both');
  const deps = (opts.dependsOn ?? []).map((depId) => {
    const dep = getTask(ctx.db, depId);
    if (dep.projectId !== row.id) throw new Error(`T${depId} belongs to another project`);
    if (dep.status === 'FAILED' || dep.status === 'CANCELED') throw new Error(`T${depId} is ${dep.status}`);
    return dep;
  });
  if (opts.nextPr && (deps.length !== 1 || opts.startFrom)) throw new Error('--next-pr needs exactly one dependency (the last task of the previous PR) and no start branch');
  // Personal projects work directly on their base branch unless the task names a branch (task-branches.ts).
  const direct = directChoice(worksOnBase(ctx.settings, cfg), cfg, opts, deps.map((d) => Boolean(d.onBase)));
  const branches = nameTaskBranch(ctx.db, cfg, row.id, { ...checkTaskBranches(cfg, direct.choice, deps.map((d) => d.baseBranch ?? cfg.base_branch)), ...(direct.onBase ? { onBase: true } : {}) }, opts);
  const specWarnings = enforceSpec(checkSpec(ctx, cfg, row.id, { title: opts.title, description: opts.description, checks: opts.checks, criteriaText: opts.criteria, scope: opts.scope }));
  const task = insertTask(ctx.db, {
    dependsOn: opts.dependsOn,
    projectId: row.id,
    title: opts.title,
    description: opts.description,
    ...criteriaColumns({ checks: opts.checks, scope: opts.scope, text: opts.criteria }),
    priority: opts.priority,
    agentType: opts.agent ?? cfg.default_agent,
    ...branches,
    stackedOn: opts.nextPr ? deps[0]!.id : undefined,
    skipTests: opts.skipTests,
  });
  if (specWarnings.length) recordEvent(ctx.db, 'spec.warnings', { taskId: task.id, payload: { warnings: specWarnings } });
  if (opts.ticket) markTriaged(ctx, opts.ticket, 'delegated', task.id);
  return { ...task, specWarnings };
}

export interface RetryOptions {
  /** Switch to another agent (starts a fresh session in the same worktree). */
  agent?: AgentType;
  /** Drop the agent session and start a new conversation. */
  fresh?: boolean;
  /** Extra instructions for the agent. */
  message?: string;
}

/**
 * Puts a BLOCKED/FAILED/CANCELED task back to work. A task blocked only on
 * test confirmation goes straight back to verification.
 */
export function retryTask(ctx: OrcaContext, id: number, opts: RetryOptions = {}): Task {
  const task = getTask(ctx.db, id);
  if (!['BLOCKED', 'FAILED', 'CANCELED'].includes(task.status)) {
    throw new Error(`T${id} is ${task.status}; only BLOCKED, FAILED or CANCELED tasks can be retried`);
  }
  if (task.workspacePath && task.baseCommit) {
    const head = gitTry(task.workspacePath, ['rev-parse', 'HEAD']);
    if (head && head !== task.baseCommit) {
      throw new Error(`T${id}'s branch has commits beyond its base; inspect ${task.workspacePath} and reset it yourself first`);
    }
  }

  const reverify =
    task.status === 'BLOCKED' &&
    task.blockedReason === 'verify_unconfirmed' &&
    !opts.agent &&
    !opts.fresh &&
    !opts.message &&
    task.workspacePath !== null &&
    statusPorcelain(task.workspacePath) !== '';
  if (reverify) {
    transitionTask(ctx.db, id, 'VERIFYING', { event: { retry: true } });
    return getTask(ctx.db, id);
  }

  if (task.blockedReason === 'dependency_failed') {
    transitionTask(ctx.db, id, 'QUEUED', { event: { retry: true } });
    return getTask(ctx.db, id);
  }

  const switching = opts.agent !== undefined && opts.agent !== task.agentType;
  const note = task.blockedDetail ? `The previous attempt stopped: ${task.blockedDetail}.` : 'The previous attempt stopped.';
  transitionTask(ctx.db, id, 'READY', {
    patch: {
      agentType: opts.agent ?? task.agentType,
      sessionId: switching || opts.fresh ? null : task.sessionId,
      repairAttempts: 0,
      reviewFixes: 0,
      planReviewFixes: 0,
      pendingFeedback: [note, opts.message ?? 'Continue the task.'].join('\n'),
      currentActivity: null,
    },
    event: { retry: true, agent: opts.agent ?? task.agentType, fresh: Boolean(opts.fresh) },
  });
  return getTask(ctx.db, id);
}

/** Stops the agent if running and marks the task CANCELED. The worktree is kept. */
/** Why tasks get canceled, for the track record (unclear and too big point at the spec, the rest at the idea). */
export const CANCEL_REASONS = ['unclear', 'wrong_approach', 'not_needed', 'too_big', 'other'] as const;

/** "u", "unclear", "wrong approach", free text... -> a reason (free text kept as other). */
export function cancelReason(input: string | undefined): { reason: (typeof CANCEL_REASONS)[number]; note?: string } | null {
  const s = (input ?? '').trim().toLowerCase();
  if (!s) return null;
  const byKey: Record<string, (typeof CANCEL_REASONS)[number]> = { u: 'unclear', w: 'wrong_approach', n: 'not_needed', b: 'too_big', o: 'other' };
  const hit = byKey[s] ?? CANCEL_REASONS.find((r) => r === s.replace(/[\s-]+/g, '_'));
  return hit ? { reason: hit } : { reason: 'other', note: input!.trim().slice(0, 200) };
}

export async function cancelTask(ctx: OrcaContext, id: number, opts: { reason?: string } = {}): Promise<void> {
  const task = getTask(ctx.db, id);
  if (TERMINAL.includes(task.status)) throw new Error(`T${id} is already ${task.status}`);
  const why = cancelReason(opts.reason);
  if (why) recordEvent(ctx.db, 'task.cancel_reason', { taskId: id, payload: why });
  if (task.status === 'REVIEW_READY') recordOutcome(ctx, task, 'canceled');
  transitionTask(ctx.db, id, 'CANCELED', { patch: { currentActivity: null } });
  for (const run of listRuns(ctx.db, id).filter((r) => r.status === 'running')) {
    if (run.pid !== null) await stopProcessGroup(run.pid, run.processStart);
    finishRun(ctx.db, run.id, 'canceled');
    recordEvent(ctx.db, 'agent.canceled', { taskId: id, runId: run.id });
  }
}

/** Sends the work back to the agent with the human's review feedback. */
export function rejectTask(ctx: OrcaContext, id: number, feedback: string): void {
  const task = getTask(ctx.db, id);
  if (task.status !== 'REVIEW_READY' && task.status !== 'DONE') throw new Error(`T${id} is ${task.status}; only tasks in review or done can be rejected`);
  if (task.commitSha) throw new Error(`T${id} is already committed; create a follow-up task instead`);
  if (!feedback.trim()) throw new Error('feedback is required');
  recordOutcome(ctx, task, 'rejected');
  proposeLesson(ctx, task, 'rejected', feedback);
  transitionTask(ctx.db, id, 'READY', {
    from: ['REVIEW_READY', 'DONE'],
    patch: { pendingFeedback: humanFeedback(feedback), repairAttempts: 0, reviewFixes: 0, planReviewFixes: 0, verifiedTree: null, notice: null },
    event: { rejected: true },
  });
}

/** Changes priority (higher runs first). */
export function setPriority(ctx: OrcaContext, id: number, priority: number): void {
  getTask(ctx.db, id);
  ctx.db.prepare('UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ?').run(priority, new Date().toISOString(), id);
}
