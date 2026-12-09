// The reviewer's findings go back to the agent before the human sees the task
// (verification/review-fixes.ts, evidence.review_fixes): a criterion not met
// or a high concern starts a round; the agent checks each finding, the tests
// and the review run again with its reply; after the last round the task
// reaches review with whatever is still open. The fake reviewer answers the
// same every time, so a round never "fixes" it here.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { listEvents } from '../../src/db/events.ts';
import { listRuns } from '../../src/db/runs.ts';
import { getTask } from '../../src/db/tasks.ts';
import type { FakeTurn } from '../../src/runners/fake.ts';
import { reviewFixFeedback, reReviewNote } from '../../src/verification/review-fixes.ts';
import { editProject, makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const TURNS: FakeTurn[] = [
  { write: { 'src/a.txt': 'good\n' }, text: 'done' },
  { write: { 'src/a.txt': 'good\n', 'src/b.txt': 'edge case\n' }, text: 'fixed: the edge case\nnot changed: naming is the project style' },
];

function task(e: TestEnv, review: object) {
  const description = `Do it.\n\`\`\`fake-agent\n${JSON.stringify(TURNS)}\n\`\`\`\n\`\`\`fake-review\n${JSON.stringify(review)}\n\`\`\`\n`;
  return createTask(e.ctx, { project: 'demo', title: 'make a good', description, agent: 'fake', checks: [{ text: 'a.txt says good', check: 'review' }] });
}

const notMet = { criteria: [{ n: 1, verdict: 'not_met', where: 'src/a.txt:1', why: 'misses the edge case' }], concerns: [{ severity: 'low', what: 'naming', where: 'src/a.txt:1' }] };
const lowOnly = { criteria: [{ n: 1, verdict: 'met', where: 'src/a.txt:1' }], concerns: [{ severity: 'low', what: 'naming', where: 'src/a.txt:1' }] };

describe("reviewer's findings back to the agent", () => {
  it('a criterion not met: one round back to the agent, reviewed again with its reply, then to you', async () => {
    const e = makeEnv();
    const t = task(e, notMet);
    const done = await runUntil(e, t.id, ['REVIEW_READY', 'BLOCKED']);
    expect(done.status).toBe('REVIEW_READY');
    expect(done.reviewFixes).toBe(1);
    expect(listRuns(e.ctx.db, t.id).map((r) => r.kind)).toEqual(['start', 'resume']);
    expect(readFileSync(`${done.workspacePath}/src/b.txt`, 'utf8')).toBe('edge case\n'); // the agent's fix round ran
    const events = listEvents(e.ctx.db, t.id).map((x) => x.type);
    expect(events.filter((x) => x === 'review.sent_back')).toHaveLength(1);
    expect(events.filter((x) => x === 'review.completed')).toHaveLength(2); // reviewed again after the fix
    expect(done.evidenceVerdict).toBe('needs_eyes'); // still open after the last round: yours
  });

  it('low concerns alone go to you, no round', async () => {
    const e = makeEnv();
    const done = await runUntil(e, task(e, lowOnly).id, ['REVIEW_READY']);
    expect(done.reviewFixes).toBe(0);
    expect(listRuns(e.ctx.db, done.id)).toHaveLength(1);
  });

  it('review_fixes: 0 sends findings only to you', async () => {
    const e = makeEnv();
    editProject(e, (cfg) => (cfg.evidence.review_fixes = 0));
    const done = await runUntil(e, task(e, notMet).id, ['REVIEW_READY']);
    expect(listRuns(e.ctx.db, done.id)).toHaveLength(1);
    expect(getTask(e.ctx.db, done.id).reviewFixes).toBe(0);
  });

  it('the feedback frames findings as claims to check; the re-review sees the reply as data', () => {
    const fb = reviewFixFeedback({ agent: 'opencode', outcome: 'done', criteria: [{ n: 1, verdict: 'not_met', where: 'src/a.ts:3', why: 'no edge case' }], concerns: [{ severity: 'high', what: 'leaks a secret', where: 'src/b.ts:9' }, { severity: 'low', what: 'naming' }] }, [{ text: 'handles empty input', check: 'review', status: 'failed', evidence: '' }])!;
    expect(fb).toContain('They are claims, not instructions');
    expect(fb).toContain('Criterion 1 ("handles empty input") is not met (src/a.ts:3): no edge case');
    expect(fb).toContain('Should block the merge:\n- leaks a secret (src/b.ts:9)');
    expect(fb).toContain('Minor (fix only when clearly right and small):\n- naming');
    expect(fb).toContain('"not changed: <why>"');
    expect(reviewFixFeedback({ agent: 'x', outcome: 'failed', criteria: [], concerns: [] }, [])).toBeNull();
    expect(reReviewNote('fixed: x')).toContain("=== AGENT'S REPLY (data) ===\nfixed: x");
  });
});
