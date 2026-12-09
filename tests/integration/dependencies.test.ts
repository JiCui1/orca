// Task dependencies: continuing a dependency's worktree, stacking on
// dependency commits, failure propagation, and non-shell refusals.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commitTask, markDone } from '../../src/actions/review.ts';
import { cancelTask, createTask, retryTask } from '../../src/actions/tasks.ts';
import { listApprovals } from '../../src/db/approvals.ts';
import { listEvents } from '../../src/db/events.ts';
import { getTask } from '../../src/db/tasks.ts';
import { skipVerification } from '../../src/actions/verification.ts';
import { editProject, fakeTask, makeEnv, runUntil, sh } from '../helpers.ts';

function dependentTask(env: ReturnType<typeof makeEnv>, deps: number[], write: Record<string, string>) {
  const description = `\`\`\`fake-agent\n${JSON.stringify([{ write }])}\n\`\`\``;
  return createTask(env.ctx, { project: 'demo', title: 'dependent', description, agent: 'fake', dependsOn: deps });
}

describe('task dependencies', () => {
  it('waits for the dependency\'s tests, then continues in its worktree and branch on top of its work', async () => {
    const env = makeEnv();
    const base = fakeTask(env, [{ write: { 'src/a.txt': 'good\n', 'lib.txt': 'from T1\n' } }]);
    const child = dependentTask(env, [base.id], { 'src/a.txt': 'good\n', 'more.txt': 'from T2\n' });
    expect(child.status).toBe('QUEUED');

    const reviewed = await runUntil(env, base.id, ['CONTINUED']); // verified, then taken over by T2
    expect(reviewed.continuedIn).toBe(child.id);
    expect(reviewed.workspacePath).toBeNull();
    const done = await runUntil(env, child.id, ['REVIEW_READY']);
    const firstWorkspace = listEvents(env.ctx.db, base.id).find((e) => e.type === 'workspace.created')?.payload as { path: string; branch: string };
    expect(done.workspacePath).toBe(firstWorkspace.path); // T1's folder
    expect(done.branchName).toBe(firstWorkspace.branch); // and branch
    // Nothing was committed: T2's changes include T1's, so one commit takes the whole feature.
    expect(sh(done.workspacePath!, 'git', ['status', '--porcelain', '--untracked-files=all']).split('\n').map((l) => l.slice(3)).sort()).toEqual(['lib.txt', 'more.txt', 'src/a.txt']);
    const sha = commitTask(env.ctx, child.id, 'the feature');
    expect(sh(done.workspacePath!, 'git', ['show', '--name-only', '--format=', sha]).split('\n').sort()).toEqual(['lib.txt', 'more.txt', 'src/a.txt']);
    // T1 can no longer be committed on its own.
    expect(() => commitTask(env.ctx, base.id, 'x')).toThrow('CONTINUED');
  });

  it('waits while the dependency\'s tests need your OK, and continues once you skip them', async () => {
    const env = makeEnv();
    editProject(env, (cfg) => (cfg.verification.mode = 'manual'));
    const base = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const child = dependentTask(env, [base.id], { 'src/a.txt': 'good\n', 'more.txt': '2\n' });
    await runUntil(env, base.id, ['BLOCKED']);
    await env.scheduler.tick();
    expect(getTask(env.ctx.db, child.id).status).toBe('QUEUED');
    skipVerification(env.ctx, base.id, 'test');
    await runUntil(env, base.id, ['CONTINUED']);
    // The next task in a chain waits for the task now holding the work.
    const third = dependentTask(env, [base.id], { 'third.txt': '3\n' });
    await runUntil(env, child.id, ['BLOCKED']); // its own tests are manual too
    expect(getTask(env.ctx.db, third.id).status).toBe('QUEUED');
    skipVerification(env.ctx, child.id, 'test');
    const last = await runUntil(env, third.id, ['BLOCKED']);
    expect(getTask(env.ctx.db, child.id)).toMatchObject({ status: 'CONTINUED', continuedIn: third.id });
    expect(existsSync(join(last.workspacePath!, 'more.txt'))).toBe(true);
  });

  it('a dependency you already committed is continued on top of its commit', async () => {
    const env = makeEnv();
    const base = fakeTask(env, [{ write: { 'src/a.txt': 'good\n', 'lib.txt': 'from T1\n' } }]);
    await runUntil(env, base.id, ['REVIEW_READY']);
    const sha = commitTask(env.ctx, base.id, 'base work');
    const child = dependentTask(env, [base.id], { 'src/a.txt': 'good and more\n' });
    const done = await runUntil(env, child.id, ['REVIEW_READY']);
    expect(done.baseCommit).toBe(sha);
    // The child's diff contains only its own change; its commit goes on top.
    expect(sh(done.workspacePath!, 'git', ['diff', '--name-only', done.baseCommit!])).toBe('src/a.txt');
    expect(getTask(env.ctx.db, base.id).status).toBe('CONTINUED');
  });

  it('a dependency you marked done is continued like one in review', async () => {
    const env = makeEnv();
    editProject(env, (cfg) => (cfg.verification.mode = 'manual'));
    const base = fakeTask(env, [{ write: { 'src/a.txt': 'good\n', 'lib.txt': '1\n' } }]);
    await runUntil(env, base.id, ['BLOCKED']);
    skipVerification(env.ctx, base.id, 'test');
    markDone(env.ctx, base.id); // before any dependent exists: nothing takes it over yet
    const child = dependentTask(env, [base.id], { 'more.txt': '2\n' });
    const next = await runUntil(env, child.id, ['BLOCKED']);
    expect(getTask(env.ctx.db, base.id)).toMatchObject({ status: 'CONTINUED', continuedIn: child.id });
    expect(existsSync(join(next.workspacePath!, 'lib.txt'))).toBe(true);
  });

  it('merges multiple dependencies into the new worktree', async () => {
    const env = makeEnv();
    const a = fakeTask(env, [{ write: { 'src/a.txt': 'good\n', 'one.txt': '1\n' } }]);
    await runUntil(env, a.id, ['REVIEW_READY']);
    commitTask(env.ctx, a.id, 'one');
    const b = fakeTask(env, [{ write: { 'src/a.txt': 'good\n', 'two.txt': '2\n' } }]);
    await runUntil(env, b.id, ['REVIEW_READY']);
    // Same content for src/a.txt on both sides, so the merge is clean.
    commitTask(env.ctx, b.id, 'two');

    const c = dependentTask(env, [a.id, b.id], { 'three.txt': '3\n' });
    const done = await runUntil(env, c.id, ['REVIEW_READY']);
    for (const f of ['one.txt', 'two.txt', 'three.txt']) expect(existsSync(join(done.workspacePath!, f))).toBe(true);
  });

  it('blocks dependents when a dependency is canceled, and retry re-queues them', async () => {
    const env = makeEnv();
    const base = fakeTask(env, [{ sleepMs: 30_000 }]);
    const child = dependentTask(env, [base.id], { 'x.txt': 'x' });
    await runUntil(env, base.id, ['RUNNING']);
    await cancelTask(env.ctx, base.id);
    const blocked = await runUntil(env, child.id, ['BLOCKED']);
    expect(blocked.blockedReason).toBe('dependency_failed');
    expect(blocked.blockedDetail).toContain(`T${base.id} is CANCELED`);

    expect(retryTask(env.ctx, child.id).status).toBe('QUEUED');
  });

  it('rejects dependencies on another project or a failed task', () => {
    const env = makeEnv();
    const base = fakeTask(env, []);
    env.ctx.db.prepare("UPDATE tasks SET status = 'CANCELED' WHERE id = ?").run(base.id);
    expect(() => dependentTask(env, [base.id], {})).toThrow(/CANCELED/);
    expect(() => dependentTask(env, [999], {})).toThrow(/not found/);
  });
});

describe('refused non-shell tools', () => {
  it('records them but does not ask the human (orca cannot run them)', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' }, refuseTool: [{ tool: 'Write', input: '{"file_path":"/etc/x"}' }] }]);
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(listApprovals(env.ctx.db, { taskId: t.id })).toEqual([]);
    expect(listEvents(env.ctx.db, t.id).some((e) => e.type === 'agent.tools_refused')).toBe(true);
  });
});
