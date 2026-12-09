// Step 3 of docs/verification.md: the independent reviewer. It can confirm
// a review criterion only with a file:line that exists, can lower any
// verdict, and is ignored when it breaks its read-only rules or answers
// nothing readable. The fake agent reviews itself in tests.

import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import type { FakeTurn } from '../../src/runners/fake.ts';
import { reviewerFor } from '../../src/scheduler/review-step.ts';
import type { Criterion } from '../../src/verification/criteria.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { editProject, makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

const REVIEW: Criterion = { text: 'a.txt says good', check: 'review' };

function task(e: TestEnv, review: string | null, checks: Criterion[] = [REVIEW], turns: FakeTurn[] = [{ write: { 'src/a.txt': 'good\n' }, text: 'trust me' }]) {
  const description = `Do it.\n\`\`\`fake-agent\n${JSON.stringify(turns)}\n\`\`\`\n${review === null ? '' : `\`\`\`fake-review\n${review}\n\`\`\`\n`}`;
  return createTask(e.ctx, { project: 'demo', title: 'make a good', description, agent: 'fake', checks });
}

async function evidenceOf(e: TestEnv, t: { id: number }) {
  await runUntil(e, t.id, ['REVIEW_READY']);
  return readEvidence(taskLogDir(e.ctx.paths, t.id))!;
}

const met = (where: string) => JSON.stringify({ criteria: [{ n: 1, verdict: 'met', where, why: 'writes good' }], concerns: [] });

describe('independent reviewer', () => {
  it('confirms a review criterion with a real file:line: verified', async () => {
    const e = makeEnv();
    const ev = await evidenceOf(e, task(e, met('src/a.txt:1')));
    expect(ev.review).toMatchObject({ agent: 'fake', outcome: 'done' });
    expect(ev.criteria[0]).toMatchObject({ status: 'supported', evidence: expect.stringContaining('cites src/a.txt:1') });
    expect(ev.verdict).toBe('verified');
    expect(sh(e.repo, 'git', ['worktree', 'list'])).not.toContain('.orca-review');
  });

  it('"met" citing a file that does not exist counts for nothing', async () => {
    const e = makeEnv();
    const ev = await evidenceOf(e, task(e, met('src/imaginary.ts:12')));
    expect(ev.criteria[0]).toMatchObject({ status: 'unchecked', evidence: expect.stringContaining('cited no file that exists') });
    expect(ev.verdict).toBe('needs_eyes');
  });

  it('can lower but never raise: a dispute or a high concern needs your eyes, a low concern is a note', async () => {
    const e = makeEnv();
    const disputed = await evidenceOf(e, task(e, JSON.stringify({ criteria: [{ n: 1, verdict: 'not_met', where: 'src/a.txt:1', why: 'says good but the task wanted great' }], concerns: [] })));
    expect(disputed.criteria[0]?.status).toBe('failed');
    expect(disputed.verdict).toBe('needs_eyes');

    const high = await evidenceOf(e, task(e, JSON.stringify({ criteria: [{ n: 1, verdict: 'met', where: 'src/a.txt' }], concerns: [{ severity: 'high', what: 'drops existing data', where: 'src/a.txt:1' }] })));
    expect(high).toMatchObject({ verdict: 'needs_eyes', reasons: [expect.stringContaining('drops existing data')] });

    const low = await evidenceOf(e, task(e, JSON.stringify({ criteria: [{ n: 1, verdict: 'met', where: 'src/a.txt' }], concerns: [{ severity: 'low', what: 'no trailing newline check' }] })));
    expect(low.verdict).toBe('verified_notes');

    // A manual criterion can't be confirmed by the reviewer.
    const manual = await evidenceOf(e, task(e, met('src/a.txt'), [{ text: 'looks right', check: 'manual' }]));
    expect(manual.criteria[0]?.status).toBe('unchecked');
  });

  it('is ignored when it edits files or gives no readable answer', async () => {
    const e = makeEnv();
    const wrote = await evidenceOf(e, task(e, 'WRITE'));
    expect(wrote.review).toMatchObject({ outcome: 'failed', detail: expect.stringContaining('changed files despite read-only') });
    expect(wrote.verdict).toBe('needs_eyes');

    const garbage = await evidenceOf(e, task(e, 'GARBAGE'));
    expect(garbage.review).toMatchObject({ outcome: 'failed', detail: 'the reviewer gave no readable answer' });
    expect(garbage.criteria[0]?.evidence).toContain("the reviewer didn't run");
  });

  it('a different model reviews: no second agent means no review, said plainly; off per project', async () => {
    const e = makeEnv();
    expect(reviewerFor(e.ctx, 'opencode')).toEqual({ none: expect.stringContaining('enable claude') });
    editProject(e, (cfg) => (cfg.evidence.review = 'off'));
    const ev = await evidenceOf(e, task(e, met('src/a.txt')));
    expect(ev.review).toBeUndefined();
    expect(ev.verdict).toBe('needs_eyes');
  });
});
