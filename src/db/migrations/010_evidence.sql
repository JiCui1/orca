-- Verification evidence (docs/verification.md).
-- criteria_json: acceptance criteria with how each is checked
--   ([{"text": "...", "check": "test"|"review"|"manual", "test": "tests/FooTest.php"}]);
--   NULL for older tasks (their plain-text criteria count as manual).
-- scope_json: path globs the change should stay inside (NULL: no scope).
-- start_tree: tree hash of the worktree when the task's first run started,
--   the "before" side of every evidence diff (continued tasks start from
--   the earlier task's uncommitted work).
-- evidence_verdict: verdict of the latest evidence report
--   (verified, verified_notes, needs_eyes, not_done).
ALTER TABLE tasks ADD COLUMN criteria_json TEXT;
ALTER TABLE tasks ADD COLUMN scope_json TEXT;
ALTER TABLE tasks ADD COLUMN start_tree TEXT;
ALTER TABLE tasks ADD COLUMN evidence_verdict TEXT;
