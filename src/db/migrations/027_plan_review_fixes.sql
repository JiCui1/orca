-- Fix rounds the whole-plan review sent a plan's last task back for (evidence.plan_review_fixes); reset when the human retries or rejects.
ALTER TABLE tasks ADD COLUMN plan_review_fixes INTEGER NOT NULL DEFAULT 0;
