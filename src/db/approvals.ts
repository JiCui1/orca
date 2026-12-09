// Approval rows: commands an agent wanted to run that the policy refused.
// The human approves (orca runs it) or denies; then the agent is resumed.

import type { Approval } from '../domain/types.ts';
import { camelRow, type Db, now } from './database.ts';

export function insertApproval(db: Db, a: { taskId: number; runId: number; tool: string; command: string }): Approval {
  const row = db
    .prepare(
      `INSERT INTO approvals (task_id, run_id, tool, command, status, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?) RETURNING *`,
    )
    .get(a.taskId, a.runId, a.tool, a.command, now());
  return camelRow<Approval>(row);
}

export function getApproval(db: Db, id: number): Approval {
  const r = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id);
  if (!r) throw new Error(`approval A${id} not found`);
  return camelRow<Approval>(r);
}

export function listApprovals(db: Db, opts: { taskId?: number; pendingOnly?: boolean } = {}): Approval[] {
  const where: string[] = [];
  const params: number[] = [];
  if (opts.taskId !== undefined) {
    where.push('task_id = ?');
    params.push(opts.taskId);
  }
  if (opts.pendingOnly) where.push("status = 'pending'");
  const sql = `SELECT * FROM approvals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`;
  return db
    .prepare(sql)
    .all(...params)
    .map((r) => camelRow<Approval>(r));
}

/** Records the decision. Returns false if it was already decided. */
export function decideApproval(
  db: Db,
  id: number,
  status: 'approved' | 'denied',
  result: { exitCode?: number | null; logPath?: string | null } = {},
): boolean {
  const res = db
    .prepare(
      `UPDATE approvals SET status = ?, result_exit_code = ?, result_log_path = ?, decided_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(status, result.exitCode ?? null, result.logPath ?? null, now(), id);
  return res.changes === 1;
}

/** Approvals decided since the given run, i.e. the ones to report back to the agent. */
export function approvalsForRun(db: Db, runId: number): Approval[] {
  return db
    .prepare('SELECT * FROM approvals WHERE run_id = ? ORDER BY id')
    .all(runId)
    .map((r) => camelRow<Approval>(r));
}

/** Stores the model's first look at a pending command. */
export function setApprovalReview(db: Db, id: number, review: string): void {
  db.prepare('UPDATE approvals SET review = ? WHERE id = ?').run(review, id);
}
