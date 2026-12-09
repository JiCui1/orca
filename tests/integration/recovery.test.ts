// Crash recovery, cancellation, timeouts, concurrency limits, worktrees.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanTask } from '../../src/actions/cleanup.ts';
import { cancelTask } from '../../src/actions/tasks.ts';
import { listRuns } from '../../src/db/runs.ts';
import { getTask, listTasks, transitionTask } from '../../src/db/tasks.ts';
import { projectForTask } from '../../src/scheduler/context.ts';
import { Scheduler } from '../../src/scheduler/scheduler.ts';
import { isProcessAlive } from '../../src/supervisor/process.ts';
import { ensureWorktree } from '../../src/workspace/worktree.ts';
import { fakeTask, makeEnv, runUntil } from '../helpers.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('recovery', () => {
  it('re-adopts an agent that kept running while orca was down', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ sleepMs: 800, write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, t.id, ['RUNNING']);
    await wait(200);
    const run = listRuns(env.ctx.db, t.id)[0]!;
    expect(run.pid).not.toBeNull();

    // Simulate an orca crash: throw away the scheduler (and its in-memory state).
    env.scheduler = new Scheduler(env.ctx);
    env.scheduler.recover();
    expect(getTask(env.ctx.db, t.id).status).toBe('RUNNING'); // not relaunched, not failed
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(listRuns(env.ctx.db, t.id)).toHaveLength(1); // no duplicate run
  });

  it('escalates a task orphaned during setup instead of relaunching it', () => {
    const env = makeEnv();
    const t = fakeTask(env, []);
    transitionTask(env.ctx.db, t.id, 'RUNNING');
    env.scheduler.recover();
    const after = getTask(env.ctx.db, t.id);
    expect(after.status).toBe('BLOCKED');
    expect(after.blockedReason).toBe('interrupted');
  });
});

describe('cancellation and timeouts', () => {
  it('cancel stops the agent process group', async () => {
    const env = makeEnv();
    const t = fakeTask(env, [{ sleepMs: 30_000 }]);
    await runUntil(env, t.id, ['RUNNING']);
    await wait(300);
    const run = listRuns(env.ctx.db, t.id)[0]!;
    await cancelTask(env.ctx, t.id);
    expect(isProcessAlive(run.pid!, run.processStart)).toBe(false);
    expect(getTask(env.ctx.db, t.id).status).toBe('CANCELED');
    expect(listRuns(env.ctx.db, t.id)[0]!.status).toBe('canceled');
    await env.scheduler.tick(); // must not resurrect it
    expect(getTask(env.ctx.db, t.id).status).toBe('CANCELED');
  });

  it('times out a hung agent', async () => {
    const env = makeEnv({ settings: (s) => (s.scheduler.agent_timeout_minutes = 0.01) });
    const t = fakeTask(env, [{ sleepMs: 30_000 }]);
    const blocked = await runUntil(env, t.id, ['BLOCKED']);
    expect(blocked.blockedReason).toBe('timeout');
    expect(listRuns(env.ctx.db, t.id)[0]!.status).toBe('timed_out');
  });
});

describe('scheduling', () => {
  it('never exceeds the concurrency limit and prefers higher priority', async () => {
    const env = makeEnv({ settings: (s) => (s.scheduler.max_concurrent_agents = 1) });
    const low = fakeTask(env, [{ sleepMs: 300, write: { 'src/a.txt': 'good\n' } }], 'low', 0);
    const high = fakeTask(env, [{ sleepMs: 300, write: { 'src/a.txt': 'good\n' } }], 'high', 5);
    let maxActive = 0;
    for (let i = 0; i < 400; i++) {
      await env.scheduler.tick();
      const active = listTasks(env.ctx.db, { statuses: ['RUNNING', 'VERIFYING'] }).length;
      maxActive = Math.max(maxActive, active);
      if (getTask(env.ctx.db, low.id).status === 'REVIEW_READY' && !env.scheduler.isBusy()) break;
      await wait(20);
    }
    expect(maxActive).toBe(1);
    const firstRun = (id: number) => listRuns(env.ctx.db, id)[0]!.id;
    expect(firstRun(high.id)).toBeLessThan(firstRun(low.id));
  });
});

describe('worktrees', () => {
  it('reuses its own worktree, refuses foreign directories, protects uncommitted work', async () => {
    const env = makeEnv();
    const { cfg } = projectForTask(env.ctx, fakeTask(env, []));
    const a = ensureWorktree(cfg, env.ctx.settings.workspace_root, 99);
    expect(a.reused).toBe(false);
    expect(ensureWorktree(cfg, env.ctx.settings.workspace_root, 99).reused).toBe(true);

    const foreign = join(env.ctx.settings.workspace_root, 'demo', 'T98');
    mkdirSync(foreign, { recursive: true });
    expect(() => ensureWorktree(cfg, env.ctx.settings.workspace_root, 98)).toThrow(/not an orca worktree/);

    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    await cancelTask(env.ctx, t.id);
    writeFileSync(join(done.workspacePath!, 'wip.txt'), 'unsaved');
    expect(() => cleanTask(env.ctx, t.id)).toThrow(/uncommitted/);
    cleanTask(env.ctx, t.id, { force: true });
    expect(existsSync(done.workspacePath!)).toBe(false);
  });
});
