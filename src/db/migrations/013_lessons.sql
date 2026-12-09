-- Playbook lessons orca proposes from your rejections and edits
-- (docs/playbook.md). They reach the playbook only when you accept them.
-- status: proposed, accepted, dismissed.
CREATE TABLE lessons (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  task_id INTEGER REFERENCES tasks(id),
  source TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  created_at TEXT NOT NULL
);
CREATE INDEX lessons_project ON lessons(project_id);
