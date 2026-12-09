-- Tasks that work directly on the project's base branch (e.g. main) in the
-- human's checkout, no new branch: personal projects (settings
-- projects.direct_roots, or the project's workspace.direct). on_base = 1.
ALTER TABLE tasks ADD COLUMN on_base INTEGER NOT NULL DEFAULT 0;
