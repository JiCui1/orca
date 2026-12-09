-- Per-task branches chosen by the human: the branch the task starts from and
-- is compared against (e.g. master for a hotfix, release/x for sprint work;
-- NULL = the project's base_branch), and the name to push the work under
-- (e.g. hotfix/acme-qc-mail; NULL = suggested at push time).
ALTER TABLE tasks ADD COLUMN base_branch TEXT;
ALTER TABLE tasks ADD COLUMN push_branch TEXT;
