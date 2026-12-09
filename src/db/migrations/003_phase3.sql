-- Phase 3: manual verification, agent pauses, scheduler state.

-- Tree hash the human approved for one verification run (`orca verify`).
ALTER TABLE tasks ADD COLUMN verify_approved_tree TEXT;
-- 1 when the human moved the task to review without running tests (`orca skip-verify`).
ALTER TABLE tasks ADD COLUMN verification_skipped INTEGER NOT NULL DEFAULT 0;

-- Agents the scheduler must not start (usage limit hit, or paused by hand).
CREATE TABLE agent_pauses (
  agent TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  paused_at TEXT NOT NULL
);

-- Small key/value state the scheduler publishes for `orca status` (e.g. why new starts are held).
CREATE TABLE scheduler_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
