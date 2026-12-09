// The next PR of a feature (scheduler/stack.ts): work starts on top of the
// earlier PR's work, stays uncommitted, follows its review fixes, and moves
// onto the base branch once that PR is merged (merge commit), so each PR
// holds only its own commits.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitTask, planPush, pushTask } from '../../src/actions/review.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { activityLine, taskDetail } from '../../src/cli/views.ts';
import { getTask } from '../../src/db/tasks.ts';
import { parseNotice, reconcileAll } from '../../src/scheduler/reconcile.ts';
import { git, workingTreeHash } from '../../src/workspace/git.ts';
import { makeEnv, runUntil, type TestEnv } from '../helpers.ts';

const script = (files: Record<string, string>) => `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: files }])}\n\`\`\``;
const task = (env: TestEnv, title: string, files: Record<string, string>, extra: object = {}) =>
  createTask(env.ctx, { project: 'demo', title, agent: 'fake', description: script(files), ...extra });
const changed = (ws: string, base: string) => git(ws, ['diff', '--name-only', base, workingTreeHash(ws)]).split('\n').filter(Boolean);

/** Merges a pushed branch into main on the remote with a merge commit (what Bitbucket does). */
function mergeOnRemote(env: TestEnv, branch: string) {
  git(env.repo, ['fetch', '-q', 'origin']);
  git(env.repo, ['merge', '-q', '--no-ff', '-m', `Merged in ${branch}`, `origin/${branch}`]);
  git(env.repo, ['push', '-q', 'origin', 'main']);
}

describe('next PR of a feature', () => {
  it('works on top of PR 1 now, uncommitted; follows its review fix; moves onto main once PR 1 is merged', async () => {
    const env = makeEnv();
    const one = await runUntil(env, task(env, 'Add rates table', { 'src/a.txt': 'good\n', 'src/rates.txt': 'rates v1\n' }).id, ['REVIEW_READY']);
    const two = task(env, 'Add rate form', { 'src/form.txt': 'form\n' }, { dependsOn: [one.id], nextPr: true });
    expect(two.stackedOn).toBe(one.id);

    const r2 = await runUntil(env, two.id, ['REVIEW_READY']);
    expect(r2.workspacePath).not.toBe(one.workspacePath); // its own worktree, not CONTINUED
    expect(getTask(env.ctx.db, one.id).status).toBe('REVIEW_READY');
    expect(readFileSync(join(r2.workspacePath!, 'src/rates.txt'), 'utf8')).toBe('rates v1\n'); // built on PR 1's work
    expect(changed(r2.workspacePath!, r2.baseCommit!)).toEqual(['src/form.txt']); // its diff is only its own
    expect(() => commitTask(env.ctx, two.id, 'Add rate form')).toThrow(`next PR after T${one.id}`);
    expect(activityLine(env.ctx, r2)).toContain('commit once that PR is merged');
    expect(taskDetail(env.ctx, r2).nextPr).toEqual({ after: `T${one.id}`, waitsFor: `T${one.id}`, waitsForStatus: 'REVIEW_READY', earlierPrMerged: false, conflict: null });

    // A review fix on PR 1: PR 2's changes move on top of it.
    writeFileSync(join(one.workspacePath!, 'src/rates.txt'), 'rates v2\n');
    expect((await reconcileAll(env.ctx, { fetch: false })).changes).toContain(`T${two.id}: T${one.id}'s work changed → moved on top of it`);
    const moved = await runUntil(env, two.id, ['REVIEW_READY']); // checked again
    expect(readFileSync(join(moved.workspacePath!, 'src/rates.txt'), 'utf8')).toBe('rates v2\n');
    expect(changed(moved.workspacePath!, moved.baseCommit!)).toEqual(['src/form.txt']);
    expect((await reconcileAll(env.ctx, { fetch: false })).changes).toEqual([]); // nothing twice

    // PR 1 committed, pushed, merged with a merge commit.
    commitTask(env.ctx, one.id, 'Add rates table', { force: true });
    const push = planPush(env.ctx, one.id);
    pushTask(env.ctx, one.id, push);
    mergeOnRemote(env, push.branch);
    // Merged exactly as PR 2 was checked on top of it: same files, no second check.
    expect((await reconcileAll(env.ctx)).changes).toContain(`T${two.id}: T${one.id}'s PR is merged → its work now starts on main, files unchanged: it can be finished`);
    const ready = getTask(env.ctx.db, two.id);
    expect(ready.status).toBe('REVIEW_READY');
    expect(ready.verifiedTree).toBe(moved.verifiedTree);
    expect(ready.stackedOn).toBeNull();
    const main = git(env.repo, ['rev-parse', 'origin/main']);
    expect(ready.baseCommit).toBe(main);
    expect(changed(ready.workspacePath!, main)).toEqual(['src/form.txt']);

    const sha = commitTask(env.ctx, two.id, 'Add rate form');
    expect(git(env.repo, ['log', '--format=%s', `${main}..${sha}`])).toBe('Add rate form'); // PR 2 holds only its own commit
    expect(git(env.repo, ['log', '--format=%an', `${main}..${sha}`])).not.toContain('orca'); // no snapshot in its history
  });

  it("a conflict with PR 1's review fix: nothing is changed, a notice lists the files", async () => {
    const env = makeEnv();
    const one = await runUntil(env, task(env, 'Part one', { 'src/a.txt': 'good\n', 'src/shared.txt': 'one\n' }).id, ['REVIEW_READY']);
    const two = await runUntil(env, task(env, 'Part two', { 'src/shared.txt': 'two\n' }, { dependsOn: [one.id], nextPr: true }).id, ['REVIEW_READY']);
    const before = workingTreeHash(two.workspacePath!);
    writeFileSync(join(one.workspacePath!, 'src/shared.txt'), 'one, fixed\n');
    await reconcileAll(env.ctx, { fetch: false });
    const t = getTask(env.ctx.db, two.id);
    expect(t.status).toBe('REVIEW_READY');
    expect(workingTreeHash(two.workspacePath!)).toBe(before);
    expect(parseNotice(t)).toMatchObject({ kind: 'stack_conflict', text: expect.stringContaining('conflicts in src/shared.txt') });
    expect((await reconcileAll(env.ctx, { fetch: false })).changes).toEqual([]); // the same conflict isn't reported again
  });

  it('PR 1 already merged when the next PR starts: it starts on main, nothing to wait for', async () => {
    const env = makeEnv();
    const one = await runUntil(env, task(env, 'Part one', { 'src/a.txt': 'good\n' }).id, ['REVIEW_READY']);
    commitTask(env.ctx, one.id, 'Part one');
    const push = planPush(env.ctx, one.id);
    pushTask(env.ctx, one.id, push);
    mergeOnRemote(env, push.branch);
    const two = await runUntil(env, task(env, 'Part two', { 'src/b.txt': 'b\n' }, { dependsOn: [one.id], nextPr: true }).id, ['REVIEW_READY']);
    expect(two.stackedOn).toBeNull();
    expect(two.baseCommit).toBe(git(env.repo, ['rev-parse', 'origin/main']));
  });

  it('main moved on before PR 1 merged: the moved work is checked again', async () => {
    const env = makeEnv();
    const one = await runUntil(env, task(env, 'Part one', { 'src/a.txt': 'good\n' }).id, ['REVIEW_READY']);
    const two = await runUntil(env, task(env, 'Part two', { 'src/b.txt': 'b\n' }, { dependsOn: [one.id], nextPr: true }).id, ['REVIEW_READY']);
    commitTask(env.ctx, one.id, 'Part one');
    const push = planPush(env.ctx, one.id);
    pushTask(env.ctx, one.id, push);
    writeFileSync(join(env.repo, 'other.txt'), 'someone else\n'); // another change lands on main first
    git(env.repo, ['add', 'other.txt']);
    git(env.repo, ['commit', '-q', '-m', 'Other work']);
    mergeOnRemote(env, push.branch);
    expect((await reconcileAll(env.ctx)).changes).toContain(`T${two.id}: T${one.id}'s PR is merged → its work now starts on main; can be committed once checked`);
    expect(getTask(env.ctx.db, two.id).status).toBe('VERIFYING');
  });

  it('needs exactly one dependency', () => {
    const env = makeEnv();
    expect(() => task(env, 'x', { 'b.txt': 'b\n' }, { nextPr: true })).toThrow('exactly one dependency');
  });
});
