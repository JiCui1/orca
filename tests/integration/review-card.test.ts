// The review card (verification/card.ts): what changed, how orca checked it,
// what to try and where, what to watch; facts from orca, words from the reviewer.

import { describe, expect, it } from 'vitest';
import { createTask } from '../../src/actions/tasks.ts';
import { taskDetail } from '../../src/cli/views.ts';
import { taskLogDir } from '../../src/config/paths.ts';
import { getTask } from '../../src/db/tasks.ts';
import type { FakeTurn } from '../../src/runners/fake.ts';
import { buildCard, cardLines } from '../../src/verification/card.ts';
import type { Criterion } from '../../src/verification/criteria.ts';
import { readEvidence } from '../../src/verification/evidence.ts';
import { makeEnv, runUntil, type TestEnv } from '../helpers.ts';

function task(env: TestEnv, turns: FakeTurn[], review: string, checks: Criterion[]) {
  const description = `Do it.\n\`\`\`fake-agent\n${JSON.stringify(turns)}\n\`\`\`\n\`\`\`fake-review\n${review}\n\`\`\`\n`;
  return createTask(env.ctx, { project: 'demo', title: 'Accept postal codes with a space', agent: 'fake', description, checks });
}

describe('review card', () => {
  it("says what changed (reviewer), how orca checked it, what to try and what to watch", async () => {
    const env = makeEnv();
    const review = JSON.stringify({
      criteria: [{ n: 1, verdict: 'met', where: 'src/a.txt:1', why: 'good' }],
      concerns: [],
      summary: 'The postal code check now ignores spaces and case.',
      page: '/quote/start',
      steps: ['Enter "k1a 0b1" as postal code', 'Press Continue: expect the address step'],
      risks: ['Shared rule: also used on the signup form'],
    });
    const t = task(env, [{ write: { 'src/a.txt': 'good\n' }, text: 'Done! All perfect.' }], review, [{ text: 'a.txt is good', check: 'review' }]);
    await runUntil(env, t.id, ['REVIEW_READY']);
    const card = readEvidence(taskLogDir(env.ctx.paths, t.id))!.card!;
    expect(card).toMatchObject({ changed: 'The postal code check now ignores spaces and case.', changedBy: 'reviewer', size: '1 file, +1 −0' });
    expect(card.checked).toEqual(['sh check.sh passed', 'reviewer confirmed "a.txt is good" in the code']);
    expect(card.tryIt).toEqual({ url: '/quote/start', steps: ['Enter "k1a 0b1" as postal code', 'Press Continue: expect the address step'] }); // no Herd site in tests
    expect(card.watch).toEqual(['Shared rule: also used on the signup form']);
    expect(taskDetail(env.ctx, getTask(env.ctx.db, t.id)).evidence?.card).toEqual(card); // orca_task and the panel
    expect(cardLines(card)[0]).toBe('Changed   The postal code check now ignores spaces and case. (1 file, +1 −0)');
  });

  it('without the reviewer: the agent\'s claim, labeled; the site URL joins the page', () => {
    const base = { version: 1 as const, taskId: 1, tree: 't', startTree: 's', generatedAt: '', verdict: 'needs_eyes' as const, reasons: ['look at x'], criteria: [], checks: [], diff: { files: [{ path: 'a', status: 'M', added: 1, removed: 0 }], insertions: 1, deletions: 0 } };
    const card = buildCard({ ...base, tests: { outcome: 'not_run', commands: [] }, agentClaim: 'I fixed the footer link. It now points to /privacy. Also tidied CSS.' }, 'https://acme.test');
    expect(card).toMatchObject({ changedBy: 'agent', checked: ['tests NOT run'], tryIt: null, watch: ['look at x'] });
    expect(cardLines(card)[0]).toContain('agent says (unchecked): I fixed the footer link.');
    const withPage = buildCard({ ...base, tests: { outcome: 'passed', commands: [] }, agentClaim: null, review: { agent: 'x', outcome: 'done', criteria: [], concerns: [], notes: { page: '/contact', steps: ['Click Privacy'], risks: [] } } }, 'https://acme.test/');
    expect(withPage.tryIt).toEqual({ url: 'https://acme.test/contact', steps: ['Click Privacy'] });
  });
});
