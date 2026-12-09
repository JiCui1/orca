// Running many tasks: agent pause on usage limits, per-agent caps,
// resource admission, start pacing, and parallel verification.

import { describe, expect, it } from 'vitest';
import { listAgents, resumeAgent } from '../../src/actions/agents.ts';
import { activityLine } from '../../src/cli/views.ts';
import { listAgentPauses } from '../../src/db/agents.ts';
import { getSchedulerState } from '../../src/db/scheduler-state.ts';
import { getTask, listTasks } from '../../src/db/tasks.ts';
import { editProject, fakeTask, idleMachine, makeEnv, runUntil, type TestEnv } from '../helpers.ts';
import { confirmTests } from '../../src/actions/projects.ts';

function wideEnv(n: number, tweak: (s: TestEnv['ctx']['settings']) => void = () => undefined): TestEnv {
  const env = makeEnv({
    settings: (s) => {
      s.scheduler.max_concurrent_agents = n;
      s.scheduler.max_concurrent_per_project = n;
      s.scheduler.max_starts_per_tick = n;
      tweak(s);
    },
  });
  editProject(env, (cfg) => (cfg.max_concurrency = n));
  return env;
}

const running = (env: TestEnv) => listTasks(env.ctx.db, { statuses: ['RUNNING'] }).length;

describe('usage limits pause the agent', () => {
  it('holds the agent\'s other tasks until the human resumes it', async () => {
    const env = makeEnv();
    const limited = fakeTask(env, [{ error: 'usage limit reached', rateLimit: true }, { write: { 'src/a.txt': 'good\n' } }]);
    const other = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    await runUntil(env, limited.id, ['BLOCKED']);
    expect(listAgentPauses(env.ctx.db).get('fake')?.reason).toContain(`T${limited.id}`);

    for (let i = 0; i < 5; i++) await env.scheduler.tick();
    const waiting = getTask(env.ctx.db, other.id);
    expect(waiting.status).toBe('READY');
    expect(activityLine(env.ctx, waiting)).toMatch(/paused/);
    expect(listAgents(env.ctx).find((a) => a.agent === 'fake')?.rateLimited).toEqual([limited.id]);

    expect(resumeAgent(env.ctx, 'fake', { retry: true }).retried).toEqual([limited.id]);
    await runUntil(env, limited.id, ['REVIEW_READY']);
    await runUntil(env, other.id, ['REVIEW_READY']);
  });
});

describe('concurrency controls', () => {
  it('caps simultaneous runs per agent', async () => {
    const env = wideEnv(3, (s) => (s.agents.max_concurrent = { fake: 1 }));
    const tasks = [1, 2, 3].map(() => fakeTask(env, [{ sleepMs: 400, write: { 'src/a.txt': 'good\n' } }]));
    await env.scheduler.tick();
    expect(running(env)).toBe(1);
    for (const t of tasks) await runUntil(env, t.id, ['REVIEW_READY']);
  });

  it('starts at most max_starts_per_tick agents per tick', async () => {
    const env = wideEnv(3, (s) => (s.scheduler.max_starts_per_tick = 1));
    [1, 2, 3].map(() => fakeTask(env, [{ sleepMs: 400, write: { 'src/a.txt': 'good\n' } }]));
    await env.scheduler.tick();
    expect(running(env)).toBe(1);
    await env.scheduler.tick();
    expect(running(env)).toBe(2);
  });

  it('holds new starts while the machine is overloaded, and says why', async () => {
    const env = makeEnv();
    env.ctx.resources = () => ({ loadPerCpu: 5, availableMemoryMb: 100_000 });
    const t = fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]);
    for (let i = 0; i < 3; i++) await env.scheduler.tick();
    expect(getTask(env.ctx.db, t.id).status).toBe('READY');
    expect(getSchedulerState(env.ctx.db, 'hold')).toMatch(/machine busy: load 5\.0\/core/);

    env.ctx.resources = () => ({ loadPerCpu: 0.1, availableMemoryMb: 200 });
    await env.scheduler.tick();
    expect(getSchedulerState(env.ctx.db, 'hold')).toMatch(/low memory/);

    env.ctx.resources = idleMachine;
    await runUntil(env, t.id, ['REVIEW_READY']);
    expect(getSchedulerState(env.ctx.db, 'hold')).toBeNull();
  });
});

describe('verification concurrency', () => {
  async function maxParallelVerifications(exclusive: boolean): Promise<number> {
    const env = wideEnv(2);
    editProject(env, (cfg) => {
      cfg.verification.commands = ['sleep 0.6 && sh check.sh'];
      cfg.verification.exclusive = exclusive;
    });
    confirmTests(env.ctx, 'demo');
    const tasks = [1, 2].map(() => fakeTask(env, [{ write: { 'src/a.txt': 'good\n' } }]));
    let max = 0;
    const deadline = Date.now() + 15_000;
    while (tasks.some((t) => getTask(env.ctx.db, t.id).status !== 'REVIEW_READY') && Date.now() < deadline) {
      await env.scheduler.tick();
      const verifying = listTasks(env.ctx.db, { statuses: ['VERIFYING'] }).filter((t) => env.scheduler.tracker.busy.has(t.id));
      max = Math.max(max, verifying.length);
      await new Promise((r) => setTimeout(r, 30));
    }
    for (const t of tasks) expect(getTask(env.ctx.db, t.id).status).toBe('REVIEW_READY');
    return max;
  }

  it('verifies one task per project at a time by default', async () => {
    expect(await maxParallelVerifications(true)).toBe(1);
  });

  it('verifies in parallel when the project sets exclusive: false', async () => {
    expect(await maxParallelVerifications(false)).toBe(2);
  });
});
