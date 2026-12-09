-- Fix rounds the reviewer's findings sent the task back for (evidence.review_fixes); reset when the human retries or rejects.
ALTER TABLE tasks ADD COLUMN review_fixes INTEGER NOT NULL DEFAULT 0;
