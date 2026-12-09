// Verification rows: one per verification command execution.

import type { Verification, VerificationStatus } from '../domain/types.ts';
import { camelRow, type Db, now } from './database.ts';

export function insertVerification(
  db: Db,
  v: { taskId: number; runId: number | null; command: string; logPath: string },
): Verification {
  const row = db
    .prepare(
      `INSERT INTO verifications (task_id, run_id, command, status, log_path, started_at)
       VALUES (?, ?, ?, 'running', ?, ?) RETURNING *`,
    )
    .get(v.taskId, v.runId, v.command, v.logPath, now());
  return camelRow<Verification>(row);
}

export function finishVerification(
  db: Db,
  id: number,
  status: Exclude<VerificationStatus, 'running'>,
  exitCode: number | null,
): void {
  db.prepare('UPDATE verifications SET status = ?, exit_code = ?, completed_at = ? WHERE id = ?').run(
    status,
    exitCode,
    now(),
    id,
  );
}

export function listVerifications(db: Db, taskId: number): Verification[] {
  return db
    .prepare('SELECT * FROM verifications WHERE task_id = ? ORDER BY id')
    .all(taskId)
    .map((r) => camelRow<Verification>(r));
}

/** Marks verifications left 'running' by a crashed orca as failed. */
export function abandonRunningVerifications(db: Db, taskId: number): void {
  db.prepare(
    "UPDATE verifications SET status = 'failed', completed_at = ? WHERE task_id = ? AND status = 'running'",
  ).run(now(), taskId);
}
