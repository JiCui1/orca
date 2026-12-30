-- `orca project remove`: a project with task history is archived, not
-- deleted, so its finished tasks still find their config. Removed projects
-- are hidden everywhere (lists, name lookups, the scheduler).
ALTER TABLE projects ADD COLUMN removed_at TEXT;
