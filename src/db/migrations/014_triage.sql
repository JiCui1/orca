-- Triage (docs/triage.md): your decision per tracker item, so nothing is
-- offered twice (unless the item changed after you decided).
-- decision: delegated (task_id set), mine, skip.
CREATE TABLE triage_items (
  item_id TEXT PRIMARY KEY,
  decision TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  item_updated TEXT NOT NULL,
  decided_at TEXT NOT NULL
);
