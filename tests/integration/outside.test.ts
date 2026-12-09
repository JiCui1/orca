// Noticing what you did outside orca (docs/outside-orca.md): pushes,
// merges, commits and edits made with plain git update orca's records when
// git proves them, and become a notice when they are only likely.

import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitTask, markDone } from '../../src/actions/review.ts';
import { recheckTask } from '../../src/actions/verification.ts';
import { activityLine } from '../../src/cli/views.ts';
import { listOutcomes } from '../../src/db/outcomes.ts';
import { getTask } from '../../src/db/tasks.ts';
import { parseNotice, reconcileAll } from '../../src/scheduler/reconcile.ts';
import { fakeTask, makeEnv, runUntil, sh, type TestEnv } from '../helpers.ts';

async function inReview(e: TestEnv) {
  const t = fakeTask(e, [{ write: { 'src/a.txt': 'good\n' } }]);
  return runUntil(e, t.id, ['REVIEW_READY']);
}

const git = (cwd: string, ...args: string[]) => sh(cwd, 'git', args);

describe('noticing what you did outside orca', () => {
  it('you pushed it yourself: PUSHED, with the branch', async () => {
    const e = makeEnv();
    const t = await inReview(e);
    const sha = commitTask(e.ctx, t.id, 'Make a good');
    git(e.repo, 'push', '-q', 'origin', `${sha}:refs/heads/feature/mine`);
    const { changes } = await reconcileAll(e.ctx);
    expect(changes[0]).toContain('origin/feature/mine → PUSHED');
    expect(getTask(e.ctx.db, t.id)).toMatchObject({ status: 'PUSHED', pushedRef: 'origin/feature/mine' });
    expect((await reconcileAll(e.ctx)).changes).toEqual([]); // nothing twice
  });

  it('you committed it in the worktree, then pushed: COMMITTED with your commit, then PUSHED; counted as accepted', async () => {
    const e = makeEnv();
    const t = await inReview(e);
    git(t.workspacePath!, 'add', '-A');
    git(t.workspacePath!, '-c', 'user.name=me', '-c', 'user.email=me@x', 'commit', '-qm', 'mine');
    const head = git(t.workspacePath!, 'rev-parse', 'HEAD');
    await reconcileAll(e.ctx, { fetch: false });
    expect(getTask(e.ctx.db, t.id)).toMatchObject({ status: 'COMMITTED', commitSha: head });
    expect(listOutcomes(e.ctx.db).map((o) => o.outcome)).toEqual(['accepted']);
    git(e.repo, 'push', '-q', 'origin', `${head}:refs/heads/feature/mine`);
    await reconcileAll(e.ctx);
    expect(getTask(e.ctx.db, t.id).status).toBe('PUSHED');
  });

  it('you merged it into main: PUSHED as origin/main', async () => {
    const e = makeEnv();
    const t = await inReview(e);
    commitTask(e.ctx, t.id, 'Make a good');
    git(e.repo, 'merge', '-q', '--no-ff', '-m', 'merge', getTask(e.ctx.db, t.id).branchName!);
    git(e.repo, 'push', '-q', 'origin', 'main');
    await reconcileAll(e.ctx);
    expect(getTask(e.ctx.db, t.id)).toMatchObject({ status: 'PUSHED', pushedRef: 'origin/main' });
  });

  it('you squash-merged it: only likely, so a notice asks; done clears it', async () => {
    const e = makeEnv();
    const t = await inReview(e);
    commitTask(e.ctx, t.id, 'Make a good');
    git(e.repo, 'merge', '-q', '--squash', getTask(e.ctx.db, t.id).branchName!);
    git(e.repo, 'commit', '-qm', 'squashed');
    git(e.repo, 'push', '-q', 'origin', 'main');
    await reconcileAll(e.ctx);
    const task = getTask(e.ctx.db, t.id);
    expect(task.status).toBe('COMMITTED'); // never changed on a guess
    expect(parseNotice(task)).toMatchObject({ kind: 'merged_likely', ref: 'origin/main' });
    expect(activityLine(e.ctx, task)).toContain('probably merged as a squash');
    markDone(e.ctx, t.id);
    expect(getTask(e.ctx.db, t.id)).toMatchObject({ status: 'DONE', notice: null });
  });

  it('unrelated work on main is not mistaken for a merge', async () => {
    const e = makeEnv();
    const t = await inReview(e);
    writeFileSync(join(e.repo, 'other.txt'), 'x\n');
    git(e.repo, 'add', '.');
    git(e.repo, 'commit', '-qm', 'other work');
    git(e.repo, 'push', '-q', 'origin', 'main');
    await reconcileAll(e.ctx);
    expect(getTask(e.ctx.db, t.id)).toMatchObject({ status: 'REVIEW_READY', notice: null });
  });

  it('you edited it after the evidence: a notice, and recheck runs the checks again', async () => {
    const e = makeEnv();
    const t = await inReview(e);
    writeFileSync(join(t.workspacePath!, 'src/a.txt'), 'good, by me\n');
    await reconcileAll(e.ctx, { fetch: false });
    expect(parseNotice(getTask(e.ctx.db, t.id))).toMatchObject({ kind: 'edited', text: expect.stringContaining('src/a.txt') });
    recheckTask(e.ctx, t.id);
    const again = await runUntil(e, t.id, ['REVIEW_READY']);
    expect(again.notice).toBeNull();
    await reconcileAll(e.ctx, { fetch: false });
    expect(getTask(e.ctx.db, t.id).notice).toBeNull(); // the new evidence is about this code
  });

  it('its worktree is gone: a notice', async () => {
    const e = makeEnv();
    const t = await inReview(e);
    rmSync(t.workspacePath!, { recursive: true, force: true });
    await reconcileAll(e.ctx, { fetch: false });
    expect(parseNotice(getTask(e.ctx.db, t.id))?.kind).toBe('gone');
  });
});
