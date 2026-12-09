// Append-only event log. Record meaningful actions here (state changes,
// approvals, verification results). Never put raw agent output in events.

import type { OrcaEvent } from '../domain/types.ts';
import { camelRow, type Db, now } from './database.ts';

export function recordEvent(
  db: Db,
  type: string,
  opts: { taskId?: number; runId?: number; payload?: Record<string, unknown> } = {},
): void {
  db.prepare('INSERT INTO events (task_id, run_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)').run(
    opts.taskId ?? null,
    opts.runId ?? null,
    type,
    JSON.stringify(opts.payload ?? {}),
    now(),
  );
}

export function hasEvent(db: Db, taskId: number, type: string): boolean {
  return db.prepare('SELECT 1 FROM events WHERE task_id = ? AND type = ? LIMIT 1').get(taskId, type) !== undefined;
}

export function listEvents(db: Db, taskId: number): OrcaEvent[] {
  const rows = db.prepare('SELECT * FROM events WHERE task_id = ? ORDER BY id').all(taskId);
  return rows.map((r) => {
    const e = camelRow<OrcaEvent & { payload: string }>(r);
    return { ...e, payload: JSON.parse(e.payload) as Record<string, unknown> };
  });
}

/** When each task last changed status (task id -> ISO time). Other updates, like cleanup, don't count. */
export function lastStatusChanges(db: Db): Map<number, string> {
  const rows = db.prepare("SELECT task_id AS id, MAX(created_at) AS at FROM events WHERE type = 'task.status' AND task_id IS NOT NULL GROUP BY task_id").all();
  return new Map(rows.map((r) => [(r as { id: number }).id, (r as { at: string }).at]));
}
