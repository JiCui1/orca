// `orca project remove` / orca_remove_project (actions/project-remove.ts):
// orca forgets a project, never touching its repository; refused while it has
// unfinished tasks; with task history it's archived and comes back on re-add.

import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { removeProject } from '../../src/actions/project-remove.ts';
import { addProject, loadProject } from '../../src/actions/projects.ts';
import { cancelTask, createTask } from '../../src/actions/tasks.ts';
import { listProjects } from '../../src/db/projects.ts';
import { listTasks } from '../../src/db/tasks.ts';
import { projectForTask } from '../../src/scheduler/context.ts';
import { makeEnv } from '../helpers.ts';

describe('project remove', () => {
  it('no tasks: deleted, config file gone, repository untouched', () => {
    const env = makeEnv();
    const { row } = loadProject(env.ctx, 'demo');
    expect(removeProject(env.ctx, 'demo')).toMatchObject({ removed: 'demo', how: 'deleted', config: null });
    expect(existsSync(row.configPath)).toBe(false);
    expect(existsSync(env.repo)).toBe(true);
    expect(listProjects(env.ctx.db)).toEqual([]);
    expect(() => loadProject(env.ctx, 'demo')).toThrow(/unknown project/);
    addProject(env.ctx, env.repo, { name: 'demo' }); // can be added again
    expect(listProjects(env.ctx.db).map((p) => p.name)).toEqual(['demo']);
  });

  it('refused while a task is unfinished; with history: archived, hidden, and back on re-add', async () => {
    const env = makeEnv();
    const t = createTask(env.ctx, { project: 'demo', title: 'x', agent: 'fake', description: 'x' });
    expect(() => removeProject(env.ctx, 'demo')).toThrow(new RegExp(`unfinished tasks: T${t.id} \\(ready\\)`));
    await cancelTask(env.ctx, t.id);
    const r = removeProject(env.ctx, 'demo');
    expect(r).toMatchObject({ how: 'archived', tasks: 1 });
    expect(existsSync(r.config!)).toBe(true);
    expect(listProjects(env.ctx.db)).toEqual([]);
    expect(projectForTask(env.ctx, listTasks(env.ctx.db)[0]!).cfg.name).toBe('demo'); // history still reads its config
    const back = addProject(env.ctx, env.repo, { name: 'demo' });
    expect(back.row.id).toBe(loadProject(env.ctx, 'demo').row.id);
    expect(listTasks(env.ctx.db, { projectId: back.row.id })).toHaveLength(1);
  });
});
