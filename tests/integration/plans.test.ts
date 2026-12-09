// Plans: atomic creation with key-based dependencies, progress, inbox, cancel.

import { describe, expect, it } from 'vitest';
import { addProject } from '../../src/actions/projects.ts';
import { cancelPlan, createPlan, type PlanTaskInput } from '../../src/actions/plans.ts';
import { commitTask } from '../../src/actions/review.ts';
import { pauseAgentByHand } from '../../src/actions/agents.ts';
import { inbox, planSummaryById } from '../../src/cli/inbox.ts';
import { listDependencies } from '../../src/db/dependencies.ts';
import { getTask, listTasks } from '../../src/db/tasks.ts';
import { editProject, makeEnv, makeRepo, runUntil, tempDir } from '../helpers.ts';

const fake = (key: string, file: string, dependsOn?: string[]): PlanTaskInput => ({
  key,
  project: 'demo',
  title: `task ${key}`,
  description: `\`\`\`fake-agent\n[{"write":{"${file}":"good\\n"}}]\n\`\`\``,
  agent: 'fake',
  dependsOn,
});

describe('plans', () => {
  it('creates tasks with dependencies by key, runs them in order, and tracks progress', async () => {
    const env = makeEnv();
    const { plan, tasks } = createPlan(env.ctx, { title: 'Feature', goal: 'do it', tasks: [fake('a', 'src/a.txt'), fake('b', 'src/b.txt', ['a'])] });
    const [a, b] = tasks.map((t) => t.task);
    expect([a!.status, b!.status]).toEqual(['READY', 'QUEUED']);
    expect(listDependencies(env.ctx.db, b!.id)).toEqual([a!.id]);
    expect(getTask(env.ctx.db, a!.id).planId).toBe(plan.id);

    // b continues in a's worktree once a is verified; one commit at the end takes both.
    await runUntil(env, a!.id, ['CONTINUED']);
    await runUntil(env, b!.id, ['REVIEW_READY']);
    expect(inbox(env.ctx)).toEqual([expect.objectContaining({ task: `T${b!.id}`, kind: 'review', commands: expect.arrayContaining([`orca commit T${b!.id}`]) })]);
    commitTask(env.ctx, b!.id, 'feature');

    const summary = planSummaryById(env.ctx, plan.id);
    expect(summary.counts).toEqual({ CONTINUED: 1, COMMITTED: 1 });
    expect(summary.finished).toBe(true);
    expect(inbox(env.ctx).map((i) => i.kind)).toEqual(['push']);
  });

  it('accepts existing task ids as dependencies', () => {
    const env = makeEnv();
    const first = createPlan(env.ctx, { title: 'one', tasks: [fake('a', 'x')] }).tasks[0]!.task;
    const second = createPlan(env.ctx, { title: 'two', tasks: [fake('b', 'y', [`T${first.id}`])] }).tasks[0]!.task;
    expect(listDependencies(env.ctx.db, second.id)).toEqual([first.id]);
  });

  it('creates nothing when any task is invalid', () => {
    const env = makeEnv();
    const other = makeRepo(tempDir());
    addProject(env.ctx, other.repo, { name: 'other', agent: 'fake' });
    const bad: [string, PlanTaskInput[]][] = [
      ['must come before', [fake('a', 'x', ['b']), fake('b', 'y')]],
      ['duplicate key', [fake('a', 'x'), fake('a', 'y')]],
      ['not a task id', [fake('T1', 'x')]],
      ['unknown project', [fake('a', 'x'), { ...fake('b', 'y'), project: 'nope' }]],
      ['another project', [fake('a', 'x'), { ...fake('b', 'y', ['a']), project: 'other' }]],
      ['not found', [fake('a', 'x', ['T999'])]],
    ];
    for (const [error, tasks] of bad) {
      expect(() => createPlan(env.ctx, { title: 'bad', tasks }), error).toThrow(new RegExp(error));
    }
    expect(listTasks(env.ctx.db)).toHaveLength(0);
  });

  it('cancels the unfinished tasks of a plan', async () => {
    const env = makeEnv();
    const { plan, tasks } = createPlan(env.ctx, { title: 'p', tasks: [fake('a', 'x'), fake('b', 'y', ['a'])] });
    expect(await cancelPlan(env.ctx, plan.id)).toEqual(tasks.map((t) => t.task.id));
    expect(listTasks(env.ctx.db).map((t) => t.status)).toEqual(['CANCELED', 'CANCELED']);
  });
});

describe('inbox', () => {
  it('lists test decisions and paused agents with commands', async () => {
    const env = makeEnv({ confirm: false });
    editProject(env, (cfg) => (cfg.verification.mode = 'manual'));
    const t = createPlan(env.ctx, { title: 'p', tasks: [fake('a', 'src/a.txt')] }).tasks[0]!.task;
    await runUntil(env, t.id, ['BLOCKED']);
    pauseAgentByHand(env.ctx, 'claude', 'out of credits');
    expect(inbox(env.ctx)).toEqual([
      expect.objectContaining({ task: `T${t.id}`, kind: 'run-tests', commands: [`orca verify T${t.id}`, `orca skip-verify T${t.id}`] }),
      expect.objectContaining({ task: null, kind: 'agent-paused', commands: ['orca agents resume claude --retry'] }),
    ]);
  });
});
