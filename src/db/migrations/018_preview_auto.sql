-- Previews orca started by itself when a task reached review (actions/auto-preview.ts):
-- orca replaces or ends only these, never a preview you started.
ALTER TABLE previews ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
