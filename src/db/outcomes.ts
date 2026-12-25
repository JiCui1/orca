// Outcome rows: the decision on a task that had an evidence verdict (yours,
// or orca's when it finished the task by itself), with the reviewers'
// confidence then; and signals of what happened to the work afterwards.

import { camelRow, type Db, now } from './database.ts';

export type OutcomeKind = 'accepted' | 'rejected' | 'canceled';

export interface Outcome {
  id: number;
  taskId: number;
  projectId: number;
  verdict: string;
  outcome: OutcomeKind;
  edited: 0 | 1;
  /** 'orca': finished by itself (automatic finish), nobody looked. */
  decidedBy: 'you' | 'orca';
  confidence: number | null;
  planConfidence: number | null;
  createdAt: string;
}

/** What happened to the work later. All but check_ok mean "verified" didn't hold up. */
export type SignalKind = 'reverted' | 'fixed_soon' | 'changes_requested' | 'check_failed' | 'check_ok';
export const BAD_SIGNALS: readonly SignalKind[] = ['reverted', 'fixed_soon', 'changes_requested', 'check_failed'];

export interface OutcomeSignal {
  id: number;
  taskId: number;
  projectId: number;
  kind: SignalKind;
  detail: string;
  createdAt: string;
}

/** Records a signal once (the same kind and detail for a task is kept once). */
export function insertSignal(db: Db, s: { taskId: number; projectId: number; kind: SignalKind; detail?: string }): boolean {
  return db.prepare('INSERT OR IGNORE INTO outcome_signals (task_id, project_id, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(s.taskId, s.projectId, s.kind, s.detail ?? '', now()).changes > 0;
}

export function listSignals(db: Db, projectId?: number): OutcomeSignal[] {
  const rows = projectId === undefined ? db.prepare('SELECT * FROM outcome_signals ORDER BY id').all() : db.prepare('SELECT * FROM outcome_signals WHERE project_id = ? ORDER BY id').all(projectId);
  return rows.map((r) => camelRow<OutcomeSignal>(r));
}

export function insertOutcome(db: Db, o: { taskId: number; projectId: number; verdict: string; outcome: OutcomeKind; edited: boolean; decidedBy?: 'you' | 'orca'; confidence?: number | null; planConfidence?: number | null }): void {
  db.prepare('INSERT INTO outcomes (task_id, project_id, verdict, outcome, edited, decided_by, confidence, plan_confidence, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    o.taskId,
    o.projectId,
    o.verdict,
    o.outcome,
    o.edited ? 1 : 0,
    o.decidedBy ?? 'you',
    o.confidence ?? null,
    o.planConfidence ?? null,
    now(),
  );
}

export function listOutcomes(db: Db, projectId?: number): Outcome[] {
  const rows = projectId === undefined ? db.prepare('SELECT * FROM outcomes ORDER BY id').all() : db.prepare('SELECT * FROM outcomes WHERE project_id = ? ORDER BY id').all(projectId);
  return rows.map((r) => camelRow<Outcome>(r));
}
