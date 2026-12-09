-- When orca resumes a paused agent by itself (its usage limit resets); null: only you resume it.
ALTER TABLE agent_pauses ADD COLUMN resume_at TEXT;
