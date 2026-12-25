// Read models for plans and for "what needs me": every pending human
// decision with the exact command to run. Used by `orca inbox`,
// `orca plan`, and the MCP tools the coordinator reads.

import { listAgentPauses } from '../db/agents.ts';
import { listApprovals } from '../db/approvals.ts';
import { listIntake } from '../db/intake.ts';
import { commandReason, timesApproved } from '../policy/approval-hints.ts';
import { similarPatterns } from '../policy/similar-rule.ts';
import { listDependencies } from '../db/dependencies.ts';
import { nextStepOf } from '../scheduler/dependencies.ts';
import { finishBlocker, mergeBlocker } from '../actions/merge.ts';
import { parseStoredReview } from '../scheduler/approval-review-step.ts';
import { getPlan, listPlans, type Plan } from '../db/plans.ts';
import { getPullRequest } from '../db/pull-requests.ts';
import { listTasks } from '../db/tasks.ts';
import { hasEvent } from '../db/events.ts';
import { taskLogDir } from '../config/paths.ts';
import { readEvidence } from '../verification/evidence.ts';
import { prAttention } from '../scheduler/pull-requests.ts';
import type { TaskStatus } from '../domain/task-states.ts';
import { type Task, taskLabel } from '../domain/types.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { summarize, type TaskSummary } from './views.ts';

export interface InboxItem {
  task: string | null;
  kind: 'approve-command' | 'run-tests' | 'review' | 'push' | 'usage-limit' | 'blocked' | 'agent-paused' | 'main-checkout' | 'pull-request' | 'intake' | 'check-later';
  what: string;
  /** Command(s) for the human to run in their terminal. */
  commands: string[];
  /** Days since the task last changed. */
  idleDays?: number;
  /** Idle longer than cleanup.stale_after_days: finish it or delete it. */
  stale?: boolean;
  /** Intake row (kind intake): what the panel acts on. */
  intake?: number;
}

function itemFor(ctx: OrcaContext, t: Task): InboxItem[] {
  const id = taskLabel(t.id);
  const item = (kind: InboxItem['kind'], what: string, commands: string[]): InboxItem[] => [{ task: id, kind, what, commands }];
  switch (t.status) {
    case 'NEEDS_APPROVAL':
      return listApprovals(ctx.db, { taskId: t.id, pendingOnly: true }).flatMap((a) => {
        // The reviewer looks first; it comes to you only if it won't run it.
        if (ctx.settings.approvals.reviewer.enabled && !a.review) return [];
        const review = parseStoredReview(a);
        // Why it needs you, and how often you said yes to the same kind before.
        const times = timesApproved(ctx.db, t.projectId, a.command);
        const similar = similarPatterns(a.command);
        return {
          task: id,
          kind: 'approve-command' as const,
          what: `agent wants to run: ${a.command} (${review ? `${review.by}: ${review.why}` : commandReason(a.command)}${times ? `; you approved this kind ${times}× before` : ''})`,
          commands: [times && similar ? `orca approve-cmd A${a.id} --similar   (and allow it from now on)` : `orca approve-cmd A${a.id}`, `orca deny-cmd A${a.id} -r "<why>"`],
        };
      });
    case 'REVIEW_READY':
      if (nextStepOf(ctx, t)) return []; // a step: you review the feature at its last step
      if (t.stackedOn) {
        return item('review', `${t.title} (next PR after T${t.stackedOn}'s: commit once that PR is merged)`, [`orca diff ${id}`, `orca done ${id}`, `orca reject ${id} "<feedback>"`]);
      }
      return item('review', `${t.title}${t.verificationSkipped ? ' (NOT verified: tests skipped)' : ' (verified)'}`, [
        `orca diff ${id}`,
        ...(!finishBlocker(ctx, t) ? [`orca finish ${id}   (looks good: commit and into ${t.baseBranch ?? 'the base branch'}, pushed)`] : []),
        `orca done ${id}   (finished, no commit; commit later if you like)`,
        `orca commit ${id}`,
        `orca reject ${id} "<feedback>"`,
      ]);
    case 'COMMITTED':
      if (!t.onBase && !mergeBlocker(ctx, t)) return item('push', t.title, [`orca merge ${id}   (into ${t.baseBranch ?? 'the base branch'}, pushed)`, `orca push ${id}   (just the branch)`]);
      return item('push', t.title, [`orca push ${id}`, `orca done ${id}   (you pushed or merged it yourself)`]);
    case 'BLOCKED':
      switch (t.blockedReason) {
        case 'verify_manual':
        case 'verify_unconfirmed':
          return item('run-tests', t.blockedDetail ?? 'tests need your OK', [`orca verify ${id}`, `orca skip-verify ${id}`]);
        case 'rate_limit':
          if (listAgentPauses(ctx.db).get(t.agentType)?.resumeAt) return []; // orca resumes it when the limit resets
          return item('usage-limit', t.blockedDetail ?? `${t.agentType} hit a usage limit`, [
            `orca agents resume ${t.agentType} --retry`,
            `orca retry ${id} --agent ${t.agentType === 'claude' ? 'opencode' : 'claude'}`,
          ]);
        default:
          return item('blocked', `${t.blockedReason}: ${t.blockedDetail ?? ''}`, [`orca task show ${id}`, `orca retry ${id}`]);
      }
    case 'PUSHED':
    case 'DONE': {
      const why = t.commitSha ? prAttention(getPullRequest(ctx.db, t.id)) : null;
      return why ? item('pull-request', why, [`orca pr ${id}   (comments and link; marks it seen)`, `orca chat   (e.g. "fix the review comments on ${id}" as a follow-up task)`]) : [];
    }
    case 'CANCELED':
    case 'FAILED':
      // Finished but still holding the human's main checkout on its branch.
      if (!t.workspacePath || !t.homeBranch) return [];
      return item('main-checkout', `${t.status.toLowerCase()} task still has your main checkout on ${t.branchName ?? 'its branch'}`, [
        `orca clean ${id} --force   (switches back to ${t.homeBranch}; leftovers are stashed and saved as a patch)`,
        `orca retry ${id}`,
      ]);
    default:
      return [];
  }
}

/** Everything waiting on the human, oldest first. Long-idle tasks are flagged stale. */
export function inbox(ctx: OrcaContext, nowMs = Date.now()): InboxItem[] {
  const staleDays = ctx.settings.cleanup.stale_after_days;
  const items = listTasks(ctx.db).flatMap((t) => {
    const idleDays = Math.floor((nowMs - Date.parse(t.updatedAt)) / 86_400_000);
    const stale = staleDays > 0 && idleDays >= staleDays;
    return itemFor(ctx, t).map((i) =>
      stale ? { ...i, idleDays, stale, what: `${i.what} (idle ${idleDays}d)`, commands: [...i.commands, `orca task delete ${taskLabel(t.id)}`] } : i,
    );
  });
  // Check later: manual checks of finished tasks (they didn't hold the verdict), until you say you checked them.
  for (const t of listTasks(ctx.db, { statuses: ['DONE', 'COMMITTED', 'PUSHED'] })) {
    if (nowMs - Date.parse(t.updatedAt) > 30 * 86_400_000 || hasEvent(ctx.db, t.id, 'task.checked')) continue;
    const ev = readEvidence(taskLogDir(ctx.paths, t.id));
    // Notes of a task orca finished by itself (auto_finish_with_notes): you never saw them at review.
    const notes = ev?.verdict === 'verified_notes' && hasEvent(ctx.db, t.id, 'finish.auto') ? ev.reasons.map((r) => `note: ${r}`) : [];
    const later = [...(ev?.card?.later ?? []), ...notes];
    if (later.length) items.push({ task: taskLabel(t.id), kind: 'check-later', what: `check later: ${later.join('; ')}`, commands: [`orca checked ${taskLabel(t.id)}   (once you've checked)`] });
  }
  // Intake (docs/intake.md): task drafts waiting for your OK, questions to send.
  for (const i of listIntake(ctx.db, { openOnly: true })) {
    items.push(
      i.outcome === 'draft'
        ? { task: null, kind: 'intake', intake: i.id, what: `new ${i.source} ${i.itemId}: ${i.title} (task drafted, waits for your OK)`, commands: [`orca intake show I${i.id}`, `orca intake approve I${i.id}`, `orca intake dismiss I${i.id}`] }
        : { task: null, kind: 'intake', intake: i.id, what: `new ${i.source} ${i.itemId}: ${i.title}: ask first: ${i.question ?? ''}`, commands: [`orca intake show I${i.id} --copy`, `orca intake dismiss I${i.id}   (once sent)`] },
    );
  }
  for (const p of listAgentPauses(ctx.db).values()) {
    if (p.resumeAt) continue; // resumes by itself (orca agents shows when)
    items.push({ task: null, kind: 'agent-paused', what: `${p.agent} paused: ${p.reason}`, commands: [`orca agents resume ${p.agent} --retry`] });
  }
  return items;
}

export interface PlanSummary {
  id: string;
  title: string;
  goal: string;
  createdAt: string;
  counts: Partial<Record<TaskStatus, number>>;
  /** No task has work left for orca or the human (all committed, pushed, failed or canceled). */
  finished: boolean;
  tasks: (TaskSummary & { dependsOn: string[] })[];
}

export function planSummary(ctx: OrcaContext, plan: Plan): PlanSummary {
  const tasks = listTasks(ctx.db, { planId: plan.id });
  const counts: Partial<Record<TaskStatus, number>> = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
  return {
    id: `P${plan.id}`,
    title: plan.title,
    goal: plan.goal,
    createdAt: plan.createdAt,
    counts,
    finished: tasks.length > 0 && tasks.every((t) => (['DONE', 'COMMITTED', 'PUSHED', 'FAILED', 'CANCELED', 'CONTINUED'] as TaskStatus[]).includes(t.status)),
    tasks: tasks.map((t) => ({ ...summarize(ctx, t), dependsOn: listDependencies(ctx.db, t.id).map(taskLabel) })),
  };
}

export function allPlanSummaries(ctx: OrcaContext, includeFinished = false): PlanSummary[] {
  return listPlans(ctx.db)
    .map((p) => planSummary(ctx, p))
    .filter((p) => includeFinished || !p.finished);
}

export function planSummaryById(ctx: OrcaContext, id: number): PlanSummary {
  return planSummary(ctx, getPlan(ctx.db, id));
}

