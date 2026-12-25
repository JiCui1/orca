// The whole-plan review (scheduler/plan-review-step.ts): when a plan's last
// task is done, the reviewer checks every task's work together against the
// plan's goal; a high concern or low confidence goes back to that task's
// agent once (evidence.plan_review_fixes), then the card shows both scores.

import { describe, expect, it } from 'vitest';
import { createPlan, type PlanTaskInput } from '../../src/actions/plans.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { hasEvent } from '../../src/db/events.ts';
import { getTask } from '../../src/db/tasks.ts';
import { cardLines } from '../../src/verification/card.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { makeEnv, runUntil } from '../helpers.ts';

const step = (key: string, file: string, dependsOn?: string[], planReviews?: object[]): PlanTaskInput => ({
  key,
  project: 'demo',
  title: `task ${key}`,
  description: `Do ${key}.\n\`\`\`fake-agent\n${JSON.stringify([{ write: { [file]: 'good\n' } }, { write: { [file]: 'good\n', 'src/glue.txt': 'wired\n' } }])}\n\`\`\`${planReviews ? `\n\`\`\`fake-plan-review\n${JSON.stringify(planReviews)}\n\`\`\`` : ''}`,
  agent: 'fake',
  dependsOn,
});

describe('whole-plan review', () => {
  it("the last task: the whole plan is reviewed, a high concern goes back once, the card shows 85 (was 40)", async () => {
    const env = makeEnv();
    const { tasks } = createPlan(env.ctx, {
      title: 'Feature',
      goal: 'a and b work together',
      tasks: [
        step('a', 'src/a.txt'),
        step('b', 'src/b.txt', ['a'], [
          { criteria: [], concerns: [{ severity: 'high', what: 'b never calls a', where: 'src/b.txt:1' }], confidence: 40, confidence_why: 'the parts are not connected' },
          { criteria: [], concerns: [], confidence: 85, confidence_why: 'b uses a now', summary: 'a and b, wired together' },
        ]),
      ],
    });
    const [a, b] = tasks.map((t) => t.task);
    await runUntil(env, a!.id, ['CONTINUED']);
    expect(hasEvent(env.ctx.db, a!.id, 'plan-review.completed')).toBe(false); // not the last one
    const last = await runUntil(env, b!.id, ['REVIEW_READY']);
    expect(last.planReviewFixes).toBe(1);
    expect(hasEvent(env.ctx.db, b!.id, 'plan-review.sent_back')).toBe(true);
    const ev = readEvidence(taskLogDir(env.ctx.paths, b!.id))!;
    expect(ev.planReview).toMatchObject({ outcome: 'done', confidence: 85, confidenceBefore: 40, tasks: [a!.id, b!.id] });
    expect(ev.reasons.join(' ')).not.toContain('whole P');
    expect(cardLines(ev.card!)).toContain(`Whole P${getTask(env.ctx.db, b!.id).planId} (2 tasks): 85/100 (was 40 before the fixes): b uses a now`);
  });

  it('still wrong after the round: the high concern holds the last task for you', async () => {
    const env = makeEnv();
    const { tasks } = createPlan(env.ctx, {
      title: 'Feature',
      tasks: [step('a', 'src/a.txt'), step('b', 'src/b.txt', ['a'], [{ criteria: [], concerns: [{ severity: 'high', what: 'b never calls a' }], confidence: 85 }])],
    });
    const b = await runUntil(env, tasks[1]!.task.id, ['REVIEW_READY'], 30_000);
    expect(b.evidenceVerdict).toBe('needs_eyes');
    expect(readEvidence(taskLogDir(env.ctx.paths, b.id))!.reasons.join(' ')).toMatch(/whole P\d+: reviewer \(fake\): b never calls a/);
  });

  it('independent tasks: only the one that finishes the plan runs it; a one-task plan never does', async () => {
    const env = makeEnv();
    const { tasks } = createPlan(env.ctx, { title: 'Two parts', tasks: [step('a', 'src/a.txt'), step('b', 'src/a.txt')] }); // the test project's check needs src/a.txt
    const [a, b] = tasks.map((t) => t.task);
    await runUntil(env, a!.id, ['REVIEW_READY', 'PUSHED']);
    await runUntil(env, b!.id, ['REVIEW_READY', 'PUSHED']);
    const ran = [a!.id, b!.id].filter((id) => hasEvent(env.ctx.db, id, 'plan-review.completed'));
    expect(ran).toHaveLength(1);

    const one = createPlan(env.ctx, { title: 'One', tasks: [step('c', 'src/a.txt')] }).tasks[0]!.task;
    await runUntil(env, one.id, ['REVIEW_READY', 'PUSHED']);
    expect(hasEvent(env.ctx.db, one.id, 'plan-review.completed')).toBe(false);
  });
});
