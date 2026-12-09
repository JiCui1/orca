// Key/value state the running scheduler publishes for status displays.
// Keys: 'hold' = why new agent starts are currently held back (resources).

import { type Db, now } from './database.ts';

export type SchedulerStateKey = 'hold';

export function getSchedulerState(db: Db, key: SchedulerStateKey): string | null {
  const r = db.prepare('SELECT value FROM scheduler_state WHERE key = ?').get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

/** Sets the value, or deletes the key when value is null. */
export function setSchedulerState(db: Db, key: SchedulerStateKey, value: string | null): void {
  if (value === null) db.prepare('DELETE FROM scheduler_state WHERE key = ?').run(key);
  else {
    db.prepare(
      'INSERT INTO scheduler_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
    ).run(key, value, now());
  }
}
