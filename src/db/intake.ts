// Intake rows (migrations 019, 025): one per version of a tracker item orca looked at.

import { camelRow, type Db, now } from './database.ts';

export type IntakeOutcome = 'started' | 'draft' | 'ask' | 'yours' | 'skip';

export interface IntakeItem {
  id: number;
  itemId: string;
  itemUpdated: string;
  source: string;
  title: string;
  url: string;
  project: string | null;
  outcome: IntakeOutcome;
  /** JSON string[] */
  reasons: string;
  draftJson: string | null;
  question: string | null;
  /** JSON ContextNote[]: what intake found in brain (untrusted), or null. */
  contextJson: string | null;
  taskId: number | null;
  /** superseded: a newer version of the same tracker item replaced this open draft or question. */
  status: 'open' | 'approved' | 'dismissed' | 'done' | 'superseded';
  createdAt: string;
}

export function insertIntake(db: Db, i: Omit<IntakeItem, 'id' | 'status' | 'createdAt'>): IntakeItem {
  // The item changed since an open draft or question about it: the new version replaces it (one per item).
  db.prepare("UPDATE intake_items SET status = 'superseded' WHERE item_id = ? AND source = ? AND status = 'open' AND outcome IN ('draft', 'ask')").run(i.itemId, i.source);
  const row = db
    .prepare(
      'INSERT INTO intake_items (item_id, item_updated, source, title, url, project, outcome, reasons, draft_json, question, context_json, task_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *',
    )
    .get(i.itemId, i.itemUpdated, i.source, i.title, i.url, i.project, i.outcome, i.reasons, i.draftJson, i.question, i.contextJson, i.taskId, i.outcome === 'started' ? 'done' : 'open', now());
  return camelRow<IntakeItem>(row);
}

export const seenIntake = (db: Db, itemId: string, updated: string): boolean => Boolean(db.prepare('SELECT 1 FROM intake_items WHERE item_id = ? AND item_updated = ?').get(itemId, updated));

export function getIntake(db: Db, id: number): IntakeItem {
  const r = db.prepare('SELECT * FROM intake_items WHERE id = ?').get(id);
  if (!r) throw new Error(`intake item I${id} not found`);
  return camelRow<IntakeItem>(r);
}

export function listIntake(db: Db, opts: { since?: string; openOnly?: boolean } = {}): IntakeItem[] {
  const where = [...(opts.since ? ['created_at >= ?'] : []), ...(opts.openOnly ? ["status = 'open'", "outcome IN ('draft', 'ask')"] : [])];
  return db
    .prepare(`SELECT * FROM intake_items ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 200`)
    .all(...(opts.since ? [opts.since] : []))
    .map((r) => camelRow<IntakeItem>(r));
}

export function setIntakeStatus(db: Db, id: number, status: IntakeItem['status'], taskId?: number): void {
  db.prepare('UPDATE intake_items SET status = ?, task_id = COALESCE(?, task_id) WHERE id = ?').run(status, taskId ?? null, id);
}

/** Tasks intake started today (for the daily cap). */
export const startedToday = (db: Db): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM intake_items WHERE outcome = 'started' AND created_at >= ?").get(new Date(new Date().setHours(0, 0, 0, 0)).toISOString()) as { n: number }).n;
