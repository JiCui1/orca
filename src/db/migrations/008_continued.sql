-- A task whose work another task continues in the same worktree and branch
-- (its dependent, once its tests passed or were skipped). It is CONTINUED;
-- this is the task that carries its work on.
ALTER TABLE tasks ADD COLUMN continued_in INTEGER;
