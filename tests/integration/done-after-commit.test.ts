// `orca done` on a committed task: you pushed or merged it yourself, so orca
// finishes it without pushing; it can't be committed or rejected again.

import { describe, expect, it } from 'vitest';
import { commitTask, markDone, planPush } from '../../src/actions/review.ts';
import { rejectTask } from '../../src/actions/tasks.ts';
import { getTask } from '../../src/db/tasks.ts';
import { fakeTask, makeEnv, runUntil, sh } from '../helpers.ts';

describe('done after commit', () => {
  it('finishes a committed task without pushing it', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, t.id, ['REVIEW_READY']);
    const sha = commitTask(env.ctx, t.id, 'Make a good');
    const before = sh(env.origin, 'git', ['for-each-ref']);
    markDone(env.ctx, t.id);
    expect(getTask(env.ctx.db, t.id)).toMatchObject({ status: 'DONE', commitSha: sha });
    expect(sh(env.origin, 'git', ['for-each-ref'])).toBe(before);
    expect(() => commitTask(env.ctx, t.id, 'again')).toThrow(/already committed/);
    expect(() => rejectTask(env.ctx, t.id, 'more')).toThrow(/already committed/);
    expect(() => planPush(env.ctx, t.id)).toThrow(/DONE/);
  });
});
