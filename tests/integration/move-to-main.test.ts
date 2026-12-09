// Moving a task from its worktree into the main checkout (to see it on the
// local site), and everything after that happening there.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { approveCommand } from '../../src/actions/approvals.ts';
import { moveToMainCheckout, planMoveToMain } from '../../src/actions/move-to-main.ts';
import { commitTask, planPush, pushTask } from '../../src/actions/review.ts';
import { listApprovals } from '../../src/db/approvals.ts';
import { getTask } from '../../src/db/tasks.ts';
import { git } from '../../src/workspace/git.ts';
import { currentBranch } from '../../src/workspace/main-checkout.ts';
import { fakeTask, makeEnv, runUntil } from '../helpers.ts';

const work = [{ write: { 'src/a.txt': 'good\n', 'README.md': 'changed\n', 'src/new.txt': 'new file\n' } }];

describe('move to main checkout', () => {
  it('moves the changes into the main checkout as uncommitted changes, then gives it back on push', async () => {
    const env = makeEnv();
    git(env.repo, ['checkout', '-q', '-b', 'my-feature']); // the human was on their own branch
    const t = await runUntil(env, fakeTask(env, work).id, ['REVIEW_READY']);
    const worktree = t.workspacePath!;
    expect(worktree).not.toBe(env.repo);

    const r = moveToMainCheckout(env.ctx, t.id);
    expect(r).toMatchObject({ repo: env.repo, branch: t.branchName, home: 'my-feature' });
    expect(currentBranch(env.repo)).toBe(t.branchName);
    expect(readFileSync(join(env.repo, 'README.md'), 'utf8')).toBe('changed\n');
    expect(readFileSync(join(env.repo, 'src/new.txt'), 'utf8')).toBe('new file\n');
    expect(git(env.repo, ['diff', '--cached', '--name-only'])).toBe(''); // uncommitted, not staged
    expect(existsSync(worktree)).toBe(false);
    expect(readFileSync(r.patch!, 'utf8')).toContain('src/new.txt');
    const moved = getTask(env.ctx.db, t.id);
    expect(moved).toMatchObject({ workspacePath: env.repo, homeBranch: 'my-feature', status: 'REVIEW_READY' });

    // Still verified (same files), so it commits without --force; push gives the checkout back.
    commitTask(env.ctx, t.id, 'Change readme');
    expect(pushTask(env.ctx, t.id, planPush(env.ctx, t.id, 'feature/readme')).mainCheckout).toContain('my-feature');
    expect(currentBranch(env.repo)).toBe('my-feature');
    expect(git(env.repo, ['status', '--porcelain'])).toBe('');
  });

  it('refuses while your checkout has changes, or the agent is running', async () => {
    const env = makeEnv();
    const t = await runUntil(env, fakeTask(env, work).id, ['REVIEW_READY']);
    writeFileSync(join(env.repo, 'notes.txt'), 'mine\n');
    expect(() => moveToMainCheckout(env.ctx, t.id)).toThrow('uncommitted changes');
    expect(readFileSync(join(env.repo, 'notes.txt'), 'utf8')).toBe('mine\n');
    expect(existsSync(t.workspacePath!)).toBe(true);
    expect(currentBranch(t.workspacePath!)).toBe(t.branchName);

    const slow = fakeTask(env, [{ sleepMs: 3000, write: { 'b.txt': 'x\n' } }]);
    await runUntil(env, slow.id, ['RUNNING']);
    expect(() => planMoveToMain(env.ctx, slow.id)).toThrow('RUNNING');
  });

  it('lets the agent carry on in the main checkout after an approval', async () => {
    const env = makeEnv();
    const t = await runUntil(env, fakeTask(env, [{ deny: ['echo hi > approved.txt'] }, { write: { 'src/a.txt': 'good\n', 'src/later.txt': 'later\n' } }]).id, ['NEEDS_APPROVAL']);
    moveToMainCheckout(env.ctx, t.id);
    const [a] = listApprovals(env.ctx.db, { taskId: t.id, pendingOnly: true });
    await approveCommand(env.ctx, a!.id);
    expect(readFileSync(join(env.repo, 'approved.txt'), 'utf8')).toBe('hi\n'); // ran in the main checkout
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(readFileSync(join(env.repo, 'src/later.txt'), 'utf8')).toBe('later\n');
    expect(() => planMoveToMain(env.ctx, t.id)).toThrow('already works in your main checkout');
  });
});
