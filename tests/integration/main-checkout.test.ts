// Tasks that work directly in the main checkout when it is free, and give it
// back (never remove it, never discard anything).

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanTask } from '../../src/actions/cleanup.ts';
import { commitTask, markDone, planPush, pushTask } from '../../src/actions/review.ts';
import { cancelTask } from '../../src/actions/tasks.ts';
import { inbox } from '../../src/cli/inbox.ts';
import { listEvents } from '../../src/db/events.ts';
import { getTask, transitionTask, updateTask } from '../../src/db/tasks.ts';
import { activityLine } from '../../src/cli/views.ts';
import { mainCheckoutBlocker } from '../../src/scheduler/workspace.ts';
import { runJanitor } from '../../src/scheduler/janitor.ts';
import { branchExists, git } from '../../src/workspace/git.ts';
import { currentBranch } from '../../src/workspace/main-checkout.ts';
import { removeWorktree } from '../../src/workspace/worktree.ts';
import { loadProject } from '../../src/actions/projects.ts';
import { fakeTask, makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const good = [{ write: { 'src/a.txt': 'good\n' } }];

function eventPayloads(env: TestEnv, taskId: number, type: string): Record<string, unknown>[] {
  return listEvents(env.ctx.db, taskId).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>);
}

describe('main checkout', () => {
  it('is used when free, and given back as soon as the work is pushed', async () => {
    const env = makeEnv({ mainCheckout: true });
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(t.workspacePath).toBe(env.repo);
    expect(t.homeBranch).toBe('main');
    expect(currentBranch(env.repo)).toBe(t.branchName);
    expect(t.branchName).toBe('feature/test-task'); // the repo's convention, not orca/T<id>
    expect(readFileSync(join(env.repo, 'src/a.txt'), 'utf8')).toBe('good\n'); // visible where the local site serves from
    expect(existsSync(join(env.root, 'workspaces', 'demo', 'T1'))).toBe(false);

    commitTask(env.ctx, t.id, 'msg');
    const r = pushTask(env.ctx, t.id, planPush(env.ctx, t.id, 'feature/x'));
    expect(r.mainCheckout).toContain('switched back to main');
    expect(currentBranch(env.repo)).toBe('main');
    expect(git(env.repo, ['status', '--porcelain'])).toBe('');
    expect(branchExists(env.repo, t.branchName!)).toBe(false);
    expect(getTask(env.ctx.db, t.id).workspacePath).toBeNull();
    expect(git(env.origin, ['rev-parse', 'feature/x'])).toMatch(/^[0-9a-f]{40}$/);
  });

  it('is not used when it has uncommitted changes or is on another branch', async () => {
    const env = makeEnv({ mainCheckout: true });
    writeFileSync(join(env.repo, 'notes.txt'), 'my own work\n');
    const t1 = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(t1.workspacePath).not.toBe(env.repo);
    expect(eventPayloads(env, t1.id, 'workspace.main_checkout_busy')[0]?.reason).toContain('it has uncommitted changes');
    expect(readFileSync(join(env.repo, 'notes.txt'), 'utf8')).toBe('my own work\n');

    git(env.repo, ['checkout', '-q', '-b', 'my-feature']);
    const t2 = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    expect(t2.workspacePath).not.toBe(env.repo);
    expect(currentBranch(env.repo)).toBe('my-feature');
  });

  it('given back when a committed task is marked done (you pushed or merged it yourself)', async () => {
    const env = makeEnv({ mainCheckout: true });
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    commitTask(env.ctx, t.id, 'msg');
    markDone(env.ctx, t.id);
    expect(getTask(env.ctx.db, t.id)).toMatchObject({ status: 'DONE', workspacePath: null });
    expect(currentBranch(env.repo)).toBe('main');
    expect(branchExists(env.repo, t.branchName!)).toBe(true); // its commit was never pushed by orca: the branch stays
  });

  it('a done, committed task still holding it (from before) is released by the janitor; the next task gets it', async () => {
    const env = makeEnv({ mainCheckout: true });
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    commitTask(env.ctx, t.id, 'msg');
    transitionTask(env.ctx.db, t.id, 'DONE', { from: ['COMMITTED'] }); // as markDone did before
    git(env.repo, ['checkout', '-q', 'main']); // you switched back yourself
    const next = fakeTask(env, good);
    expect(mainCheckoutBlocker(env.ctx, next, loadProject(env.ctx, 'demo').cfg)).toBe(`T${t.id} is using it`);
    updateTask(env.ctx.db, next.id, { currentActivity: `waiting for your checkout (works directly on main): T${t.id} is using it` });
    expect(activityLine(env.ctx, getTask(env.ctx.db, next.id))).toContain('waiting for your checkout'); // not "waiting for a slot"
    expect(runJanitor(env.ctx).removedWorktrees).toContain(t.id);
    expect(getTask(env.ctx.db, t.id).workspacePath).toBeNull();
    expect((await runUntil(env, next.id, ['REVIEW_READY'])).workspacePath).toBe(env.repo);
  });

  it('is used by one task at a time', async () => {
    const env = makeEnv({ mainCheckout: true, settings: (s) => (s.scheduler.max_concurrent_per_project = 2) });
    const a = fakeTask(env, good);
    const b = fakeTask(env, good);
    await runUntil(env, a.id, ['REVIEW_READY']);
    await runUntil(env, b.id, ['REVIEW_READY']);
    const paths = [getTask(env.ctx.db, a.id).workspacePath, getTask(env.ctx.db, b.id).workspacePath];
    expect(paths.filter((p) => p === env.repo)).toHaveLength(1);
  });

  it('stashes leftovers of an abandoned task (never discards them) and switches back', async () => {
    const env = makeEnv({ mainCheckout: true });
    const t = await runUntil(env, fakeTask(env, [{ write: { 'src/a.txt': 'good\n', 'docs/new.md': '# new\n' } }]).id, ['REVIEW_READY']);
    await cancelTask(env.ctx, t.id);
    expect(inbox(env.ctx).some((i) => i.kind === 'main-checkout' && i.task === 'T1')).toBe(true);

    expect(runJanitor(env.ctx, null, Date.now() + 23 * 3_600_000).removedWorktrees).toEqual([]);
    expect(runJanitor(env.ctx, null, Date.now() + 25 * 3_600_000).removedWorktrees).toEqual([t.id]);
    expect(existsSync(env.repo)).toBe(true);
    expect(currentBranch(env.repo)).toBe('main');
    expect(git(env.repo, ['status', '--porcelain'])).toBe('');
    expect(git(env.repo, ['stash', 'list'])).toContain('orca T1: leftover changes');
    expect(git(env.repo, ['stash', 'show', '--include-untracked', '--name-only', 'stash@{0}'])).toContain('docs/new.md');
    expect(readFileSync(join(env.ctx.paths.logsDir, 'T1', 'final.patch'), 'utf8')).toContain('docs/new.md');
  });

  it('leaves the checkout alone when the human switched it to another branch', async () => {
    const env = makeEnv({ mainCheckout: true });
    const t = await runUntil(env, fakeTask(env, good).id, ['REVIEW_READY']);
    await cancelTask(env.ctx, t.id);
    git(env.repo, ['stash', '-u']); // the human puts the task's changes aside and moves on
    git(env.repo, ['checkout', '-q', '-b', 'my-feature']);
    const r = cleanTask(env.ctx, t.id, { force: true });
    expect(r.stash).toBeNull();
    expect(currentBranch(env.repo)).toBe('my-feature');
  });

  it('is never removed as if it were a worktree', () => {
    const env = makeEnv({ mainCheckout: true });
    const { cfg } = loadProject(env.ctx, 'demo');
    expect(() => removeWorktree(cfg, env.repo, 'orca/T1', { force: true })).toThrow('main checkout');
    expect(existsSync(join(env.repo, 'README.md'))).toBe(true);
  });
});
