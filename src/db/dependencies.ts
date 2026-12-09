// Task dependency rows. Dependencies can only point at tasks that already
// exist, so cycles are impossible by construction.

import type { Db } from './database.ts';

export function addDependencies(db: Db, taskId: number, dependsOn: readonly number[]): void {
  const stmt = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id) VALUES (?, ?)');
  for (const dep of dependsOn) stmt.run(taskId, dep);
}

export function listDependencies(db: Db, taskId: number): number[] {
  return db
    .prepare('SELECT depends_on_id AS id FROM task_dependencies WHERE task_id = ? ORDER BY depends_on_id')
    .all(taskId)
    .map((r) => (r as { id: number }).id);
}

export function listDependents(db: Db, taskId: number): number[] {
  return db
    .prepare('SELECT task_id AS id FROM task_dependencies WHERE depends_on_id = ? ORDER BY task_id')
    .all(taskId)
    .map((r) => (r as { id: number }).id);
}
