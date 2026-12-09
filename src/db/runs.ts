// Agent run rows. One row per agent process (initial start or resume).

import type { AgentType, Run, RunStatus } from '../domain/types.ts';
import { camelRow, type Db, now } from './database.ts';

export interface NewRun {
  taskId: number;
  kind: Run['kind'];
  agentType: AgentType;
  sessionId: string | null;
  logPath: string;
  stderrPath: string;
}

/** Inserts a run in status 'running'. The unique index rejects a second live run per task. */
export function insertRun(db: Db, r: NewRun): Run {
  const attempt =
    ((db.prepare('SELECT MAX(attempt) AS a FROM runs WHERE task_id = ?').get(r.taskId) as { a: number | null }).a ?? 0) + 1;
  const row = db
    .prepare(
      `INSERT INTO runs (task_id, attempt, kind, agent_type, session_id, log_path, stderr_path, status, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?) RETURNING *`,
    )
    .get(r.taskId, attempt, r.kind, r.agentType, r.sessionId, r.logPath, r.stderrPath, now());
  return camelRow<Run>(row);
}

export function getRun(db: Db, id: number): Run {
  const r = db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
  if (!r) throw new Error(`run ${id} not found`);
  return camelRow<Run>(r);
}

export function listRuns(db: Db, taskId: number): Run[] {
  return db
    .prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY id')
    .all(taskId)
    .map((r) => camelRow<Run>(r));
}

export function listLiveRuns(db: Db): Run[] {
  return db
    .prepare("SELECT * FROM runs WHERE status = 'running' ORDER BY id")
    .all()
    .map((r) => camelRow<Run>(r));
}

export function latestRun(db: Db, taskId: number): Run | undefined {
  const r = db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1').get(taskId);
  return r ? camelRow<Run>(r) : undefined;
}

export function setRunProcess(db: Db, id: number, pid: number, processStart: string | null): void {
  db.prepare('UPDATE runs SET pid = ?, process_start = ?, heartbeat_at = ? WHERE id = ?').run(pid, processStart, now(), id);
}

export function heartbeatRun(db: Db, id: number): void {
  db.prepare('UPDATE runs SET heartbeat_at = ? WHERE id = ?').run(now(), id);
}

/** Finishes a live run. Returns false if it was already finished (idempotent). */
export function finishRun(
  db: Db,
  id: number,
  status: Exclude<RunStatus, 'running'>,
  fields: { exitCode?: number | null; errorSummary?: string | null; sessionId?: string | null } = {},
): boolean {
  const res = db
    .prepare(
      `UPDATE runs SET status = ?, exit_code = ?, error_summary = ?, session_id = COALESCE(?, session_id), completed_at = ?
       WHERE id = ? AND status = 'running'`,
    )
    .run(status, fields.exitCode ?? null, fields.errorSummary ?? null, fields.sessionId ?? null, now(), id);
  return res.changes === 1;
}
