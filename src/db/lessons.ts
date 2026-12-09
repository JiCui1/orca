// Proposed playbook lessons (docs/playbook.md).

import { camelRow, type Db, now } from './database.ts';

export interface Lesson {
  id: number;
  projectId: number;
  taskId: number | null;
  /** rejected: from your feedback; edited: you changed the work before accepting. */
  source: 'rejected' | 'edited';
  text: string;
  status: 'proposed' | 'accepted' | 'dismissed';
  createdAt: string;
}

export function insertLesson(db: Db, l: { projectId: number; taskId: number; source: Lesson['source']; text: string }): Lesson {
  return camelRow<Lesson>(db.prepare('INSERT INTO lessons (project_id, task_id, source, text, created_at) VALUES (?, ?, ?, ?, ?) RETURNING *').get(l.projectId, l.taskId, l.source, l.text, now()));
}

export function listLessons(db: Db, opts: { projectId?: number; status?: Lesson['status'] } = {}): Lesson[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.projectId !== undefined) {
    where.push('project_id = ?');
    params.push(opts.projectId);
  }
  if (opts.status) {
    where.push('status = ?');
    params.push(opts.status);
  }
  return db
    .prepare(`SELECT * FROM lessons ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`)
    .all(...params)
    .map((r) => camelRow<Lesson>(r));
}

export function getLesson(db: Db, id: number): Lesson {
  const r = db.prepare('SELECT * FROM lessons WHERE id = ?').get(id);
  if (!r) throw new Error(`lesson L${id} not found`);
  return camelRow<Lesson>(r);
}

export function setLessonStatus(db: Db, id: number, status: Lesson['status'], text?: string): void {
  db.prepare('UPDATE lessons SET status = ?, text = COALESCE(?, text) WHERE id = ?').run(status, text ?? null, id);
}
