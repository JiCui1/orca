# Noticing what you do outside orca

Orca learns about your decisions through its own commands, but you also
work with plain git: you push, merge on Bitbucket, commit in the worktree,
fix a line by hand. Without noticing, those tasks go stale ("needs you" for
work that is long done), and a list that doesn't match reality stops being
trusted.

Every `scheduler.outside_check_minutes` (default 5, 0 = off) the scheduler
fetches each project's remote in the background and compares its unfinished
tasks (in review, done, committed) with what git shows. `orca sync` does the
same right away.

| What git shows | Certain? | What orca does |
|---|---|---|
| You committed the task's work on its branch (worktree clean) | yes | → COMMITTED with your commit; counted as accepted in the track record |
| You committed, but the worktree still has changes | yes | notice: commit the rest |
| The task's commit is on a remote branch (pushed, or merged into one) | yes | → PUSHED, recording the branch |
| The same changes are on the remote base branch under another commit (squash / rebase / by hand): the task's change reverse-applies cleanly there | likely | notice: "probably merged; if so, orca done T12" |
| Files changed after the evidence report | yes | notice: "you changed N files since the evidence: orca recheck T12" |
| The worktree folder is gone | yes | notice: stop or retry |

Rules:
- Only what git proves changes a task's state, through the normal state
  machine with an event (`outside.committed`, `outside.pushed`,
  `outside.noticed`). Anything likely is a notice you confirm.
- Read-only for your work: `git fetch --prune` updates remote-tracking refs;
  nothing else is written to your repository, and your main checkout is
  never switched (unlike `orca push`, which gives it back).
- A main-checkout task whose checkout you switched to another branch is left
  alone: its files say nothing about the task then.
- Offline: the last fetch's refs are used; `orca sync` says which projects
  could not fetch.

`orca recheck T12` (panel **v** on a task with that notice) runs the tests
and evidence checks again on the code as it is now; your OK covers that
exact tree. If tests fail, the agent gets the failures, as with any
verification.

## Pull requests (Bitbucket, through brain)

After the git pass, orca looks up the pull requests of tasks whose branch
reached the remote (committed, pushed, or done after a commit), for projects
whose remote is on bitbucket.org. It reads them from your brain store
(`triage.brain_db`, read-only), which syncs Bitbucket with its own token. Orca
has no token, makes no network request, and never touches a pull request.

brain stores, per pull request: state, title, link, comments, and
(`item_meta`) source and target branch, source / merge commit, all commit
hashes, who approved and who requested changes.

| What brain shows | What orca does |
|---|---|
| A pull request holding the task's own commit (COMMITTED task) | → PUSHED: proof it reached the remote, whatever the branch was called |
| A pull request from the task's branch | shown on the task (`orca pr T12`, activity line) |
| Merged / declined / superseded | shown and notified; orca stops looking (a final state) |
| Approved | notified; inbox: "merge it on Bitbucket" |
| Changes requested, or comments | notified; inbox until you look (`orca pr T12` marks it seen); fix them as a follow-up task through `orca chat` |

- Matching by commit is proof; by branch name it only follows the pull
  request (a branch name proves nothing about which commits are in it).
- Fresh as brain's last sync. `orca sync` warns when brain hasn't synced for
  24 hours; run `brain sync --source bitbucket` (incremental, quick), or
  schedule it.
- Pull requests brain synced before it stored these details have none: they
  get them the next time they change on Bitbucket.
- Comments: the latest 10 are kept (600 characters each). Untrusted text:
  shown to you, and to orca chat as data, never used to pick commands.
- A task is followed for `pull_requests.watch_days` (default 30) after its
  first check, or until its pull request is merged, declined or superseded.
- Cost: no model tokens, no network. One small row per task in
  `pull_requests`.

Code: `src/scheduler/reconcile.ts`, `src/scheduler/pull-requests.ts`,
`src/workspace/brain-pull-requests.ts`; tests: `tests/integration/outside.test.ts`,
`tests/integration/pull-requests.test.ts`.
