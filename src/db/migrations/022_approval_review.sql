-- The model's first look at a refused command (settings approvals.reviewer):
-- {"verdict": "safe" | "ask" | "error", "why": "...", "by": "<model>"}; null: not reviewed.
ALTER TABLE approvals ADD COLUMN review TEXT;
