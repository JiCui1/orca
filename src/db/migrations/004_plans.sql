-- Plans group the tasks the coordinator (or you) created for one request,
-- so their progress can be followed together.
CREATE TABLE plans (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

ALTER TABLE tasks ADD COLUMN plan_id INTEGER REFERENCES plans(id);
CREATE INDEX tasks_plan ON tasks(plan_id);
