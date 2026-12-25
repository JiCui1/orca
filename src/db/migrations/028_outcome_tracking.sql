-- Outcome tracking (docs/verification.md, "Outcome tracking"): who decided (you, or orca finishing
-- it by itself), the reviewers' confidence at that moment, and what happened afterwards.
ALTER TABLE outcomes ADD COLUMN decided_by TEXT NOT NULL DEFAULT 'you';
ALTER TABLE outcomes ADD COLUMN confidence INTEGER;
ALTER TABLE outcomes ADD COLUMN plan_confidence INTEGER;

CREATE TABLE outcome_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  project_id INTEGER NOT NULL,
  -- reverted | fixed_soon | changes_requested | check_failed | check_ok
  kind TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (task_id, kind, detail)
);
CREATE INDEX outcome_signals_task ON outcome_signals(task_id);
