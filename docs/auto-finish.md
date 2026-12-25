# Automatic finish (personal projects)

For projects that work directly on their base branch (settings
`projects.direct_roots`, or the project's `workspace.direct`), orca can finish
a task the way you would, once it comes back plain **verified**:

1. commit it, with a one-line message drafted in the style of the repository's
   recent commits (`drafts.model`; the task title without a model),
2. push the base branch, as a fast-forward only (never forced),
3. run the project's `finish.after` commands in your checkout, if any,
4. notify you with what it did.

```yaml
# ~/.orca/settings.yaml
projects:
  direct_roots: [~/Desktop/self]
  auto_finish: true            # for those projects

# ~/.orca/projects/brain.yaml (optional)
workspace:
  direct: true
finish:
  auto: true                   # overrides projects.auto_finish for this project
  after:                       # commands you wrote, run once it's in
    - uv run brain schedule install
```

Manual checks don't stop it: a task whose other checks are proven is
verified, and its manual checks go on your **check later** list
(docs/verification.md). With `projects.auto_finish_with_notes: true`,
"verified, with notes" finishes too, and its notes (a test that couldn't be
shown failing first, a low reviewer concern, a lockfile change) go on the same
list as `note: …`, since you never saw them at review. Waits for you instead: "verified, with notes", "needs your eyes", "not done",
tests skipped, or a task on its own branch (work projects and PRs are never
finished automatically). A push that fails (behind the remote, no network)
leaves the task committed and says why. `finish.after` failures are reported,
with their logs in `~/.orca/logs/T<id>/after-<n>.log`.

Code: `src/actions/auto-finish.ts`; tests: `tests/integration/auto-finish.test.ts`.

## Steps of one feature

A chain of tasks (each depending on the previous one) is finished once, at
its last step: earlier steps are not committed or pushed on their own (their
work is uncommitted in the same checkout, and the last step's commit holds
it all). The last step is finished automatically only if every earlier step
was plain "verified" too; otherwise it waits for you, and the review card
says which step to look at.

## Branches and merging (personal projects)

A personal project's task can still work on its own branch (you named one,
or a big feature split into PRs). Those are merged by orca, the way you would
merge a PR: a merge commit (`Merge branch 'feature/x'`, `--no-ff`) on the
base branch, then the base branch pushed (fast-forward only, never forced).

- Plain "verified" with automatic finish on: committed (drafted message),
  merged, pushed, `finish.after` run, by itself.
- Otherwise, after your review: `orca finish T<id>` (panel **f**) does the
  same in one command, for tasks on the base branch too (commit, push).
  `-m` for your own message; `orca merge T<id>` is the same for branches.
- The next PR of a split feature waits for the earlier one's merge as usual;
  once orca merged it, the next PR moves onto the base branch right away.
  Unchanged files (the usual case): it stays in review with its checks and
  can be finished next. Otherwise it is verified again (and finished the
  same way).
- In `orca chat`: say the tasks are reviewed and good ("commit and merge
  those") and chat finishes them in order (`orca_finish_task`), a whole
  stack in one go; it stops at a task that needs checking again. Work
  projects refuse.

Where: in your checkout when it has the base branch checked out (git refuses
if your uncommitted changes are in the way, and nothing changes); otherwise
without touching any checkout. Conflicts: nothing is merged, orca says so.

Work projects never merge with orca (pull requests are yours). A project can
opt in or out with `finish.merge: true|false` in its config.

