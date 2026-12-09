-- Initial schema. Never edit a migration that has shipped; add a new file.

CREATE TABLE projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  config_path TEXT NOT NULL,
  verify_confirmed_fingerprint TEXT,
  verify_confirmed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  acceptance_criteria TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  blocked_reason TEXT,
  blocked_detail TEXT,
  pending_feedback TEXT,
  repair_attempts INTEGER NOT NULL DEFAULT 0,
  session_id TEXT,
  workspace_path TEXT,
  branch_name TEXT,
  base_commit TEXT,
  verified_tree TEXT,
  suggested_branch TEXT,
  commit_sha TEXT,
  pushed_ref TEXT,
  current_activity TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX tasks_status ON tasks(status);

CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  attempt INTEGER NOT NULL,
  kind TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  session_id TEXT,
  pid INTEGER,
  process_start TEXT,
  log_path TEXT NOT NULL,
  stderr_path TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  error_summary TEXT,
  started_at TEXT NOT NULL,
  heartbeat_at TEXT,
  completed_at TEXT
);
CREATE INDEX runs_task ON runs(task_id);
-- At most one live run per task: the database itself prevents double dispatch.
CREATE UNIQUE INDEX runs_one_running_per_task ON runs(task_id) WHERE status = 'running';

CREATE TABLE approvals (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  run_id INTEGER NOT NULL REFERENCES runs(id),
  tool TEXT NOT NULL,
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  result_exit_code INTEGER,
  result_log_path TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX approvals_task ON approvals(task_id);

CREATE TABLE verifications (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  run_id INTEGER REFERENCES runs(id),
  command TEXT NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  log_path TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX verifications_task ON verifications(task_id);

-- Bash command patterns the human approved with --always, per project.
CREATE TABLE project_command_rules (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  pattern TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, pattern)
);

-- Append-only history. Payloads are small JSON; raw agent output lives in log files.
CREATE TABLE events (
  id INTEGER PRIMARY KEY,
  task_id INTEGER,
  run_id INTEGER,
  type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX events_task ON events(task_id);
