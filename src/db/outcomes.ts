// Outcome rows: the human's decision on a task that had an evidence verdict.

import { camelRow, type Db, now } from './database.ts';

export type OutcomeKind = 'accepted' | 'rejected' | 'canceled';

export interface Outcome {
  id: number;
  taskId: number;
  projectId: number;
  verdict: string;
  outcome: OutcomeKind;
  edited: 0 | 1;
  createdAt: string;
}

export function insertOutcome(db: Db, o: { taskId: number; projectId: number; verdict: string; outcome: OutcomeKind; edited: boolean }): void {
  db.prepare('INSERT INTO outcomes (task_id, project_id, verdict, outcome, edited, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(o.taskId, o.projectId, o.verdict, o.outcome, o.edited ? 1 : 0, now());
}

export function listOutcomes(db: Db, projectId?: number): Outcome[] {
  const rows = projectId === undefined ? db.prepare('SELECT * FROM outcomes ORDER BY id').all() : db.prepare('SELECT * FROM outcomes WHERE project_id = ? ORDER BY id').all(projectId);
  return rows.map((r) => camelRow<Outcome>(r));
}
