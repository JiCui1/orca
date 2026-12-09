// `previews`: which task's worktree a project's local site serves (see actions/preview.ts).

import { type Db, now } from './database.ts';

export interface Preview {
  projectId: number;
  taskId: number;
  /** Herd site name, e.g. "shop" (served as shop.test). */
  site: string;
  url: string;
  /** The folder the site served before (your main checkout); it goes back there. */
  homePath: string;
  startedAt: string;
  /** 1: orca started it when the task reached review (it may replace or end it); 0: you did. */
  auto: 0 | 1;
}

interface Row {
  project_id: number;
  task_id: number;
  site: string;
  url: string;
  home_path: string;
  started_at: string;
  auto: 0 | 1;
}

const toPreview = (r: Row): Preview => ({ projectId: r.project_id, taskId: r.task_id, site: r.site, url: r.url, homePath: r.home_path, startedAt: r.started_at, auto: r.auto });

export function listPreviews(db: Db): Preview[] {
  return (db.prepare('SELECT * FROM previews ORDER BY started_at').all() as unknown as Row[]).map(toPreview);
}

export function getPreview(db: Db, projectId: number): Preview | null {
  const r = db.prepare('SELECT * FROM previews WHERE project_id = ?').get(projectId) as Row | undefined;
  return r ? toPreview(r) : null;
}

export function previewOfTask(db: Db, taskId: number): Preview | null {
  const r = db.prepare('SELECT * FROM previews WHERE task_id = ?').get(taskId) as Row | undefined;
  return r ? toPreview(r) : null;
}

export function setPreview(db: Db, p: Omit<Preview, 'startedAt' | 'auto'> & { auto?: boolean }): void {
  db.prepare(
    `INSERT INTO previews (project_id, task_id, site, url, home_path, started_at, auto) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id) DO UPDATE SET task_id = excluded.task_id, site = excluded.site, url = excluded.url, started_at = excluded.started_at, auto = excluded.auto`,
  ).run(p.projectId, p.taskId, p.site, p.url, p.homePath, now(), p.auto ? 1 : 0);
}

export function clearPreview(db: Db, projectId: number): void {
  db.prepare('DELETE FROM previews WHERE project_id = ?').run(projectId);
}

/** The worktree now belongs to another task (a dependent continued in it): the preview follows. */
export function movePreview(db: Db, fromTask: number, toTask: number): void {
  db.prepare('UPDATE previews SET task_id = ? WHERE task_id = ?').run(toTask, fromTask);
}
