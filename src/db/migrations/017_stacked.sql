-- The next PR of a feature (scheduler/stack.ts, docs/pull-request-parts.md):
-- a task that starts on top of another task's work but is committed only
-- after that task's PR is merged, so the earlier PR's commits stay its own.
-- stacked_on: the task (its PR) this one waits for; NULL once it is merged
-- and the work moved onto the base branch. stack_tree: the tree of that
-- task's work this one is built on (to notice when it changes).
ALTER TABLE tasks ADD COLUMN stacked_on INTEGER REFERENCES tasks(id);
ALTER TABLE tasks ADD COLUMN stack_tree TEXT;
