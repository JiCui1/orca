// `orca project remove` (and orca_remove_project in chat, when the human
// asks): orca stops knowing the project. Its repository is never touched.
// - Unfinished tasks (queued, running, in review, waiting on you): refused;
//   cancel or finish them first. A local site still previewing a task: refused.
// - Never had a task: the row and its config file are deleted.
// - Has task history: archived. The config moves to projects/removed/, the
//   project disappears from lists, chat and the scheduler, and its finished
//   tasks still find their config. Adding it again under the same name
//   brings that history back.

import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { recordEvent } from '../db/events.ts';
import { getPreview } from '../db/previews.ts';
import { archiveProject, deleteProject } from '../db/projects.ts';
import { listTasks } from '../db/tasks.ts';
import { FINISHED } from '../domain/task-states.ts';
import type { OrcaContext } from '../scheduler/context.ts';
import { loadProject } from './projects.ts';

export interface RemovedProject {
  removed: string;
  repository: string;
  /** deleted: it never had a task; archived: its task history is kept. */
  how: 'deleted' | 'archived';
  tasks: number;
  /** Where the config went (archived), or null (deleted). */
  config: string | null;
}

export function removeProject(ctx: OrcaContext, nameOrAlias: string): RemovedProject {
  const { row, cfg } = loadProject(ctx, nameOrAlias);
  const tasks = listTasks(ctx.db, { projectId: row.id });
  const open = tasks.filter((t) => !FINISHED.includes(t.status));
  if (open.length) {
    const list = open.slice(0, 8).map((t) => `T${t.id} (${t.status.toLowerCase()})`).join(', ');
    throw new Error(`${row.name} still has unfinished tasks: ${list}${open.length > 8 ? ', …' : ''}. Cancel or finish them first.`);
  }
  const preview = getPreview(ctx.db, row.id);
  if (preview) throw new Error(`${row.name}'s local site still previews T${preview.taskId}; end the preview first (orca preview --off -p ${row.name}).`);

  if (!tasks.length) {
    deleteProject(ctx.db, row.id);
    if (existsSync(row.configPath)) rmSync(row.configPath);
    recordEvent(ctx.db, 'project.removed', { payload: { name: row.name, repository: cfg.repository, how: 'deleted' } });
    return { removed: row.name, repository: cfg.repository, how: 'deleted', tasks: 0, config: null };
  }
  const dir = join(ctx.paths.projectsDir, 'removed');
  mkdirSync(dir, { recursive: true });
  const archived = join(dir, `${row.name}-${row.id}.yaml`);
  if (existsSync(row.configPath)) renameSync(row.configPath, archived);
  archiveProject(ctx.db, row.id, archived);
  recordEvent(ctx.db, 'project.removed', { payload: { name: row.name, repository: cfg.repository, how: 'archived', tasks: tasks.length } });
  return { removed: row.name, repository: cfg.repository, how: 'archived', tasks: tasks.length, config: archived };
}
