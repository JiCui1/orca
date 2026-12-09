-- Track record (docs/verification.md, step 5): what the human did with a
-- task that had an evidence verdict. One row per decision.
-- outcome: accepted (done or commit), rejected (sent back), canceled.
-- edited: 1 when the code differed from the tree the evidence was about
-- (the human changed it before accepting).
CREATE TABLE outcomes (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  project_id INTEGER NOT NULL REFERENCES projects(id),
  verdict TEXT NOT NULL,
  outcome TEXT NOT NULL,
  edited INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX outcomes_project ON outcomes(project_id);
