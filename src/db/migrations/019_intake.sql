-- Autonomous intake (actions/intake.ts, docs/intake.md): what orca did with
-- each new tracker item assigned to you, once per version of the item.
-- outcome: started (task_id), draft (a task waiting for your OK, draft_json),
-- ask (a question to send, question), yours, skip. status: open, approved,
-- dismissed, done.
CREATE TABLE intake_items (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL,
  item_updated TEXT NOT NULL,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  project TEXT,
  outcome TEXT NOT NULL,
  reasons TEXT NOT NULL,
  draft_json TEXT,
  question TEXT,
  task_id INTEGER REFERENCES tasks(id),
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  UNIQUE (item_id, item_updated)
);
