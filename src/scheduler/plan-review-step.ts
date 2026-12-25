// The whole-plan review in the verify flow (docs/verification.md,
// "Whole-plan review"): when a plan's last task has passed its own tests and
// review, and every other task of the plan is done (in review, finished,
// committed, pushed, carried on by a later step, or given up), the reviewer
// looks at the whole plan's code against its goal. Its findings join the
// last task's report (they can only lower it); high concerns or low
// confidence go back to that task's agent, which has the feature in its
// folder, up to evidence.plan_review_fixes times. Then you're notified.

import type { ProjectConfig } from '../config/project-config.ts';
import { listDependencies } from '../db/dependencies.ts';
import { recordEvent } from '../db/events.ts';
import { getPlan, type Plan } from '../db/plans.ts';
import { getTask, listTasks, transitionTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import type { Evidence } from '../verification/evidence.ts';
import { planFixFeedback, planReviewPrompt } from '../verification/plan-review.ts';
import { addPlanReview, agentClaim, startTreeOf } from '../verification/report.ts';
import { applyReview } from '../verification/review.ts';
import type { OrcaContext } from './context.ts';
import { continuedFrom, nextStepOf } from './dependencies.ts';
import { reviewerFor, runReviewer } from './review-step.ts';
import type { RunTracker } from './tracker.ts';

/** Done as far as the plan is concerned: nothing more will happen to it without the human. */
const SETTLED = new Set<Task['status']>(['REVIEW_READY', 'DONE', 'COMMITTED', 'PUSHED', 'CONTINUED', 'FAILED', 'CANCELED']);

/** The plan this task finishes (it's the last one still going), or null. Plans of one task don't count. */
export function planFinishedBy(ctx: OrcaContext, task: Task): { plan: Plan; tasks: Task[] } | null {
  if (!task.planId || nextStepOf(ctx, task)) return null;
  const tasks = listTasks(ctx.db, { planId: task.planId }).sort((a, b) => a.id - b.id);
  if (tasks.length < 2) return null;
  if (tasks.some((t) => t.id !== task.id && !SETTLED.has(t.status))) return null;
  return { plan: getPlan(ctx.db, task.planId), tasks };
}

/** The plan tasks whose work is in this task's folder: itself, its earlier steps, and what it was built on. */
function lineOf(ctx: OrcaContext, task: Task, inPlan: ReadonlySet<number>): Task[] {
  const seen = new Map<number, Task>([[task.id, task]]);
  const queue = [task.id, ...continuedFrom(ctx, task.id).map((t) => t.id)];
  for (const id of queue) {
    if (!seen.has(id)) seen.set(id, getTask(ctx.db, id));
    for (const d of [...listDependencies(ctx.db, id), ...(getTask(ctx.db, id).stackedOn ? [getTask(ctx.db, id).stackedOn!] : [])]) {
      if (inPlan.has(d) && !seen.has(d)) queue.push(d);
    }
  }
  return [...seen.values()];
}

/**
 * Runs the whole-plan review when this task finishes its plan. Returns the
 * (updated) evidence, 'sent_back' when a fix round started, or 'stopped'.
 */
export async function planReviewStage(ctx: OrcaContext, task: Task, cfg: ProjectConfig, tree: string, ev: Evidence | null, tracker: RunTracker): Promise<Evidence | null | 'sent_back' | 'stopped'> {
  if (!ev || cfg.evidence.review === 'off') return ev;
  const done = planFinishedBy(ctx, task);
  if (!done) return ev;
  const { plan, tasks } = done;
  const ids = tasks.map((t) => t.id);
  const pick = reviewerFor(ctx, task.agentType);
  const meta = { plan: plan.id, tasks: ids };
  if (typeof pick !== 'string') return addPlanReview(ctx, task, ev, { ...meta, agent: '-', outcome: 'skipped', detail: pick.none, criteria: [], concerns: [] }, []);

  const line = lineOf(ctx, task, new Set(ids));
  const root = line.reduce((a, b) => (b.id < a.id ? b : a));
  const from = startTreeOf(root) ?? ev.startTree;
  const rules = { block: cfg.evidence.review_confidence.block_below, note: cfg.evidence.review_confidence.note_below };
  const round = task.planReviewFixes + 1;
  const res = await runReviewer(ctx, task, cfg, pick, tracker, {
    label: 'plan-review',
    from,
    to: tree,
    round,
    prompt: (diff, startCommit, context) =>
      planReviewPrompt({ plan, tasks, finalId: task.id, inCheckout: new Set(line.map((t) => t.id)), diff, startCommit, context, reply: round > 1 ? (agentClaim(ctx, task) ?? '(no reply)') : null }),
    apply: (review, dir) => ({
      review,
      // Same rules as a task's review: high concerns block, low ones are notes, low confidence holds it back.
      findings: applyReview([], [], review, dir, rules).findings.map((f) => ({ ...f, id: `plan-${f.id}`, title: `whole P${plan.id}: ${f.title}` })),
    }),
  });
  if (res === null) return 'stopped';
  if ('failed' in res) return addPlanReview(ctx, task, ev, { ...meta, agent: pick, outcome: 'failed', detail: res.failed, criteria: [], concerns: [], log: res.log }, []);

  const updated = addPlanReview(ctx, task, ev, { ...meta, ...res.review }, res.findings);
  const fresh = getTask(ctx.db, task.id);
  const feedback = fresh.planReviewFixes < cfg.evidence.plan_review_fixes ? planFixFeedback(res.review, tasks.length, rules) : null;
  if (!feedback) return updated;
  transitionTask(ctx.db, task.id, 'REPAIRING', {
    from: ['VERIFYING'],
    patch: { planReviewFixes: round, pendingFeedback: feedback, verifyApprovedTree: null, currentActivity: `whole-plan review's findings: agent checks them (round ${round}/${cfg.evidence.plan_review_fixes})` },
    event: { planReviewFix: round },
  });
  recordEvent(ctx.db, 'plan-review.sent_back', { taskId: task.id, payload: { plan: plan.id, round, high: res.review.concerns.filter((k) => k.severity === 'high').length, confidence: res.review.confidence ?? null } });
  return 'sent_back';
}
