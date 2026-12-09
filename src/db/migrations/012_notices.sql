-- Noticing what the human did outside orca (docs/outside-orca.md):
-- a note orca shows on a task when git shows something it can't act on by
-- itself, e.g. "looks merged as a squash; mark done?" or "you edited files
-- since the evidence". JSON {kind, text, ref?, at}; NULL when nothing to say.
ALTER TABLE tasks ADD COLUMN notice TEXT;
