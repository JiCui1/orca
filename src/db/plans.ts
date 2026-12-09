// Plan rows. A plan is just a named group of tasks; its progress is derived
// from the tasks' statuses.

import { camelRow, type Db, now } from './database.ts';

export interface Plan {
  id: number;
  title: string;
  goal: string;
  createdAt: string;
}

/** Call inside a transaction when tasks are created with it. */
export function insertPlan(db: Db, title: string, goal: string): Plan {
  return camelRow<Plan>(db.prepare('INSERT INTO plans (title, goal, created_at) VALUES (?, ?, ?) RETURNING *').get(title, goal, now()));
}

export function getPlan(db: Db, id: number): Plan {
  const r = db.prepare('SELECT * FROM plans WHERE id = ?').get(id);
  if (!r) throw new Error(`plan P${id} not found`);
  return camelRow<Plan>(r);
}

export function listPlans(db: Db): Plan[] {
  return db.prepare('SELECT * FROM plans ORDER BY id').all().map((r) => camelRow<Plan>(r));
}

/** Parses "P3", "p3" or "3". */
export function parsePlanId(input: string): number {
  const m = /^[Pp]?(\d+)$/.exec(input.trim());
  if (!m?.[1]) throw new Error(`invalid plan id "${input}" (expected e.g. P3)`);
  return Number(m[1]);
}
