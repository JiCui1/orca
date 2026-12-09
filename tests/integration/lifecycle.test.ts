// End-to-end task lifecycle with the fake agent: real git, real processes,
// real verification. No model calls.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanTask } from '../../src/actions/cleanup.ts';
import { commitTask, markDone, planPush, pushTask, suggestBranch } from '../../src/actions/review.ts';
import { rejectTask } from '../../src/actions/tasks.ts';
import { listEvents } from '../../src/db/events.ts';
import { listRuns } from '../../src/db/runs.ts';
import { getTask } from '../../src/db/tasks.ts';
import { listVerifications } from '../../src/db/verifications.ts';
import { fakeTask, makeEnv, runUntil, sh } from '../helpers.ts';

describe('task lifecycle', () => {
  it('runs a task from READY to PUSHED without touching the main checkout', async () => {
    const env = makeEnv();
    const mainHead = sh(env.repo, 'git', ['rev-parse', 'HEAD']);
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' }, branch: 'feature/make-a-good' }]);

    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done.workspacePath).toBe(join(env.root, 'workspaces', 'demo', `T${t.id}`));
    expect(readFileSync(join(done.workspacePath!, 'src/a.txt'), 'utf8')).toBe('good\n');
    expect(done.branchName).toBe('feature/test-task'); // the repo's convention (no branches yet: feature/ + title)
    expect(done.verifiedTree).toBeTruthy();
    expect(listVerifications(env.ctx.db, t.id).map((v) => v.status)).toEqual(['passed']);

    // The developer's checkout is untouched.
    expect(existsSync(join(env.repo, 'src/a.txt'))).toBe(false);
    expect(sh(env.repo, 'git', ['rev-parse', 'HEAD'])).toBe(mainHead);
    expect(sh(env.repo, 'git', ['status', '--porcelain'])).toBe('');

    const sha = commitTask(env.ctx, t.id, 'Make a good');
    expect(sh(done.workspacePath!, 'git', ['log', '-1', '--format=%s'])).toBe('Make a good');
    expect(suggestBranch(env.ctx, t.id)).toBe('feature/test-task'); // the branch it worked on; the agent's idea doesn't rename it

    pushTask(env.ctx, t.id, planPush(env.ctx, t.id));
    expect(sh(env.origin, 'git', ['rev-parse', 'refs/heads/feature/test-task'])).toBe(sha);
    expect(getTask(env.ctx.db, t.id).status).toBe('PUSHED');

    const statuses = listEvents(env.ctx.db, t.id).filter((e) => e.type === 'task.status').map((e) => e.payload.to);
    expect(statuses).toEqual(['RUNNING', 'VERIFYING', 'REVIEW_READY', 'COMMITTED', 'PUSHED']);
  });

  it('refuses to commit when files changed after verification', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    sh(done.workspacePath!, 'sh', ['-c', 'echo sneaky > extra.txt']);
    expect(() => commitTask(env.ctx, t.id, 'msg')).toThrow(/extra.txt/);
    expect(commitTask(env.ctx, t.id, 'msg', { force: true })).toMatch(/^[0-9a-f]{40}$/);
  });

  it('refuses to push over an existing remote branch', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, t.id, ['REVIEW_READY']);
    commitTask(env.ctx, t.id, 'msg');
    expect(() => pushTask(env.ctx, t.id, planPush(env.ctx, t.id, 'main'))).toThrow(/already exists/);
    expect(getTask(env.ctx.db, t.id).status).toBe('COMMITTED');
  });

  it('sends rejected work back to the same agent session', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }, { write: { 'src/a.txt': 'good v2\n' } }]);
    await runUntil(env, t.id, ['REVIEW_READY']);
    rejectTask(env.ctx, t.id, 'please make it v2');
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(readFileSync(join(done.workspacePath!, 'src/a.txt'), 'utf8')).toBe('good v2\n');
    const runs = listRuns(env.ctx.db, t.id);
    expect(runs.map((r) => r.kind)).toEqual(['start', 'resume']);
    expect(runs[1]!.sessionId).toBe(runs[0]!.sessionId);
  });

  it('blocks when the agent makes no changes or commits by itself', async () => {
    const env = makeEnv();
    const lazy = fakeTask(env, [{ text: 'nothing to do' }]);
    expect((await runUntil(env, lazy.id, ['BLOCKED'])).blockedReason).toBe('no_changes');
    const rogue = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' }, commit: true }]);
    expect((await runUntil(env, rogue.id, ['BLOCKED'])).blockedReason).toBe('agent_committed');
  });

  it('blocks verification until the human confirms the test setup', async () => {
    const env = makeEnv({ confirm: false });
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    expect(blocked.blockedReason).toBe('verify_unconfirmed');
    expect(listVerifications(env.ctx.db, t.id)).toEqual([]);
  });

  it('marks reviewed work done without committing; it can be cleaned (with force) or committed later', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const review = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(() => markDone(env.ctx, 999)).toThrow();
    markDone(env.ctx, t.id);
    expect(getTask(env.ctx.db, t.id).status).toBe('DONE');
    expect(() => markDone(env.ctx, t.id)).toThrow('only tasks in review or committed');
    // Nothing was committed; the changes stay in the worktree.
    expect(sh(review.workspacePath!, 'git', ['status', '--porcelain', '--untracked-files=all'])).toContain('src/a.txt');
    expect(sh(review.workspacePath!, 'git', ['rev-parse', 'HEAD'])).toBe(review.baseCommit);
    // A done task is never cleaned up silently: uncommitted work needs --force (and is saved as a patch).
    expect(() => cleanTask(env.ctx, t.id)).toThrow('uncommitted changes');
    const res = cleanTask(env.ctx, t.id, { force: true });
    expect(res.patch && readFileSync(res.patch, 'utf8')).toContain('good');
    expect(existsSync(review.workspacePath!)).toBe(false);
  });

  it('commits a done task later', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, t.id, ['REVIEW_READY']);
    markDone(env.ctx, t.id);
    commitTask(env.ctx, t.id, 'later');
    expect(getTask(env.ctx.db, t.id).status).toBe('COMMITTED');
  });
});
