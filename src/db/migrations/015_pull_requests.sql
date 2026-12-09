-- Pull request status (docs/outside-orca.md): what the pull request
-- for a task says, read from the brain store (which syncs Bitbucket).
-- pr: JSON PullRequest (state, approvals, change requests, latest comments)
-- or {"state":"NONE"} while no pull request exists yet. watching_since: the
-- first check; orca stops after pull_requests.watch_days. seen_at: when
-- you last looked at it (orca pr), so the inbox only shows what is new.
CREATE TABLE pull_requests (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  pr TEXT NOT NULL,
  watching_since TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  seen_at TEXT
);
