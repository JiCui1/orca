// Personal projects (settings projects.direct_roots / workspace.direct): tasks
// work directly on the base branch in your checkout, no new branch, unless a
// task names one. Your checkout busy: the task waits, it doesn't fail.

import { writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPlan } from '../../src/actions/plans.ts';
import { commitTask, planPush, pushTask } from '../../src/actions/review.ts';
import { createTask } from '../../src/actions/tasks.ts';
import { getTask } from '../../src/db/tasks.ts';
import { initialPrompt } from '../../src/runners/prompt.ts';
import { branchExists, git } from '../../src/workspace/git.ts';
import { currentBranch } from '../../src/workspace/main-checkout.ts';
import { makeEnv, runUntil } from '../helpers.ts';

const script = (files: Record<string, string>) => `Do it.\n\`\`\`fake-agent\n${JSON.stringify([{ write: files }])}\n\`\`\``;
const personal = () => makeEnv({ settings: (s) => { s.projects.direct_roots = [s.workspace_root.replace(/\/workspaces$/, '')]; } });

describe('personal projects: directly on the base branch', () => {
  it('works on main in your checkout, commits on main, pushes main (fast-forward), never deletes it', async () => {
    const env = personal();
    const t = createTask(env.ctx, { project: 'demo', title: 'Tweak the readme', agent: 'fake', description: script({ 'src/a.txt': 'good\n' }) });
    expect(t).toMatchObject({ onBase: 1, pushBranch: null });
    expect(initialPrompt(t)).toContain('You work directly on the project\'s base branch');
    const done = await runUntil(env, t.id, ['REVIEW_READY']);
    expect(done).toMatchObject({ workspacePath: env.repo, branchName: 'main' });
    expect(currentBranch(env.repo)).toBe('main');
    const sha = commitTask(env.ctx, t.id, 'Tweak the readme');
    expect(git(env.repo, ['rev-parse', 'main'])).toBe(sha);
    const plan = planPush(env.ctx, t.id);
    expect(plan.branch).toBe('main');
    pushTask(env.ctx, t.id, plan);
    expect(git(env.origin, ['rev-parse', 'main'])).toBe(sha);
    expect(branchExists(env.repo, 'main')).toBe(true);
    expect(currentBranch(env.repo)).toBe('main');
    expect(getTask(env.ctx.db, t.id).status).toBe('PUSHED');
  });

  it('a task that names a branch (or the human says so) keeps the usual branch', () => {
    const env = personal();
    const t = createTask(env.ctx, { project: 'demo', title: 'Experiment', agent: 'fake', branch: 'feature/try-it' });
    expect(t).toMatchObject({ onBase: 0, pushBranch: 'feature/try-it' });
    const m = createTask(env.ctx, { project: 'demo', title: 'On main, named', agent: 'fake', branch: 'main' });
    expect(m.onBase).toBe(1); // naming the base branch itself is fine here
    expect(checkPlan(env.ctx, { tasks: [{ key: 'a', project: 'demo', title: 'x', description: 'x' }] })[0]).toMatchObject({ branch: 'main', branchHow: 'directly on the base branch (personal project)' });
  });

  it('your checkout has changes: the task waits (READY, with why), then starts once it is clean', async () => {
    const env = personal();
    writeFileSync(join(env.repo, 'notes.txt'), 'mine\n');
    const t = createTask(env.ctx, { project: 'demo', title: 'Tweak', agent: 'fake', description: script({ 'src/a.txt': 'good\n' }) });
    await env.scheduler.tick();
    expect(getTask(env.ctx.db, t.id)).toMatchObject({ status: 'READY', currentActivity: expect.stringContaining('uncommitted changes') });
    rmSync(join(env.repo, 'notes.txt'));
    expect((await runUntil(env, t.id, ['REVIEW_READY'])).branchName).toBe('main');
  });

  it('work projects (outside direct_roots) still get a new branch', () => {
    const env = makeEnv();
    expect(createTask(env.ctx, { project: 'demo', title: 'Fix it', agent: 'fake' })).toMatchObject({ onBase: 0, pushBranch: 'feature/fix-it' });
  });
});
