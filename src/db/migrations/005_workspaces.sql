-- Tasks that work directly in the developer's main checkout (instead of a
-- separate worktree) remember the branch to switch back to when done.
ALTER TABLE tasks ADD COLUMN home_branch TEXT;
-- A task can start from an existing branch (e.g. to continue earlier work)
-- instead of the project's base branch.
ALTER TABLE tasks ADD COLUMN start_ref TEXT;
