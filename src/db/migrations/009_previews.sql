-- `orca preview`: which task's worktree a project's local site (Herd) serves
-- right now, and the folder it served before (your main checkout). One per project.
CREATE TABLE previews (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id),
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  site TEXT NOT NULL,
  url TEXT NOT NULL,
  home_path TEXT NOT NULL,
  started_at TEXT NOT NULL
);
