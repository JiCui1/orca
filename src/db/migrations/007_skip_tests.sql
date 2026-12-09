-- The human asked for this task to go to review without running the
-- project's tests (e.g. they would touch a real database). It is shown as
-- unverified, exactly like `orca skip-verify`.
ALTER TABLE tasks ADD COLUMN skip_tests INTEGER NOT NULL DEFAULT 0;
