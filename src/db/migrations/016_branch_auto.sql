-- Task branches named by orca in the repository's own convention
-- (workspace/branches.ts conventionBranch) instead of orca/T<id>.
-- branch_auto = 1: push_branch was chosen by orca, not the human, so it
-- may be deleted after a push like orca/T<id>, and agents are told it is
-- the repository's convention rather than the human's choice.
ALTER TABLE tasks ADD COLUMN branch_auto INTEGER NOT NULL DEFAULT 0;
