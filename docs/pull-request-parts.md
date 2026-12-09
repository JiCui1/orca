# Large features as several PRs

You split a large feature into PRs that are reviewed and merged one after
another (merge commits on Bitbucket), each holding only its own commits.
Orca lets the work for the next PR start while the earlier one is still in
review, without that work ever ending up in the earlier PR.

```
Plan "Saskatchewan support"
  PR 1  T50 rates table      → T51 rate service       (one branch, its own commits)
  PR 2  T52 quote form (new_pr, depends on T51)        (own branch, starts now, committed after PR 1 merges)
  PR 3  T53 PDF output  (new_pr, depends on T52)
```

In `orca chat`, ask for the split ("break this into PRs"): the first task of
each later PR gets `new_pr` with one dependency, the last task of the PR
before. From the CLI: `orca task add ... --depends-on T51 --next-pr`.

## What orca does

| When | Orca |
|---|---|
| The next-PR task starts | Its own worktree on top of the earlier PR's work as it is (a snapshot, not one of your commits), on its own branch. Its diff and evidence cover only its own changes |
| It reaches review | You review it like any task; `orca commit` refuses until the earlier PR is merged |
| The earlier PR gets review fixes | Its uncommitted changes move on top of the new work (a 3-way merge of the files, no commit rewritten), then it is checked again |
| The earlier PR is merged (its commit is on `origin/<base>`) | Its changes move onto the base branch, its branch now starts there, and you can commit and push it: the PR holds only its own commits. When the earlier PR merged exactly as this task was checked on top of it (same files, same diff), it stays in review with its checks; otherwise it is checked again |
| A move would conflict | Nothing is changed; the task shows a notice with the files. Resolve by hand |

- Checked every few minutes with the rest of "outside orca"
  (`scheduler.outside_check_minutes`, after the fetch), and on `orca sync`;
  right away when orca itself merged the earlier PR (`orca finish` / `orca merge`).
- Only while the task isn't running or being tested (in review or done).
- Before each move the changes are saved as `logs/T<id>/stack-<time>.patch`.
- "Merged" is proven by git: the earlier task's commit is reachable from
  `origin/<base>` (true for merge commits). A squash merge isn't detected.
- Later tasks of the same PR depend on the next-PR task normally and carry
  its wait on (they can't be committed early either).

Code: `src/scheduler/stack.ts`; tests: `tests/integration/stack.test.ts`.
