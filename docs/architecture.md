# Architecture

## Overview

```text
 you ──► orca CLI ──► actions/ ─────────────┐
                                            ▼
 orca run ──► Scheduler.tick() ──►  SQLite (~/.orca/orca.db)  ◄── orca status / task show / tmux
                 │                          ▲
                 ├─ dispatch ── worktree ── spawn agent (detached) ──► logs/T<id>/run-*/agent.jsonl
                 ├─ monitor ─── pid alive? timeout? activity ──┘
                 ├─ finalize ── parse log + git state ──► NEEDS_APPROVAL | VERIFYING | BLOCKED
                 └─ verify ──── run project commands in worktree ──► REVIEW_READY | REPAIRING | BLOCKED
```

The database is the only source of truth. The scheduler is a loop that
reads state, does one step, and writes state. If it crashes, the next
`orca run` continues from the same state.

## Task state machine

Defined in `src/domain/task-states.ts`. Only `transitionTask()` writes a
status, as a compare-and-set inside a transaction that also records an event.

```text
QUEUED ──(one dependency REVIEW_READY/DONE/COMMITTED, or all COMMITTED/PUSHED)──► READY   (a dependency FAILED/CANCELED ──► BLOCKED)
READY ──► RUNNING ──► VERIFYING ──pass──► REVIEW_READY ──commit──► COMMITTED ──push──► PUSHED
            │  ▲          │                     │  │                 ▲
            │  │          │                     │  └─done─► DONE ─commit (any time)
            │  │          └─fail─► REPAIRING ─┐  └─reject─► READY   (DONE can be rejected too)
            │  └──────────────────────────────┘
            ├─refused command─► NEEDS_APPROVAL ──(all decided)──► READY
            └─problem─► BLOCKED ──retry──► READY (or VERIFYING)
BLOCKED verify_manual / verify_unconfirmed ──orca verify──► VERIFYING
                                           ──orca skip-verify──► REVIEW_READY (marked unverified)
REVIEW_READY / DONE / COMMITTED ──its dependent takes over the worktree──► CONTINUED (continued_in)
COMMITTED ──done (you pushed/merged it yourself)──► DONE   (no further commit, reject or push)
REVIEW_READY ──orca recheck (you edited it after the evidence)──► VERIFYING
REVIEW_READY / DONE ──you committed it with plain git (noticed)──► COMMITTED ──its commit seen on the remote──► PUSHED
any non-terminal ──► CANCELED / FAILED
```

DONE means the human reviewed the work and finished it without a commit (a
step of a bigger feature, or work kept uncommitted). It counts as finished
in lists, the panel and `orca clean` (FINISHED = TERMINAL + DONE), but it
is not TERMINAL: it can still be committed, rejected or continued, and the
janitor never removes it. DONE can also follow COMMITTED, when you pushed or
merged the commit yourself; then it can only be continued or cleaned.

`BLOCKED` always carries a `blocked_reason`: `verify_unconfirmed`,
`verify_manual`, `repair_limit`, `rate_limit`, `agent_error`, `agent_committed`,
`no_changes`, `timeout`, `interrupted`, `workspace_error`, `dependency_failed`.

## Dependencies

`task_dependencies` rows point only at existing tasks, so cycles are
impossible. A dependency that is CONTINUED stands for the task that carries
its work on (`continued_in`, followed through chains). Each tick,
`promoteQueued` (`scheduler/dependencies.ts`) moves a QUEUED task to READY,
or to `BLOCKED dependency_failed` if a dependency is FAILED or CANCELED.

**One dependency** (steps of one feature): READY once the dependency is
REVIEW_READY (tests passed or skipped), DONE or COMMITTED. `prepareWorkspace`
then hands the dependency's worktree (or main checkout) and branch to the
task: the task records the workspace first, then the dependency moves to
CONTINUED with a compare-and-set (if the human committed or rejected it in
between, the start fails and the task is blocked). `base_commit` is HEAD
there, so the task's diff includes the dependency's uncommitted work and one
commit takes the whole feature. The agent is told the work is already there.
A retry reuses the taken-over folder (`workspace.continued` event).

**Several dependencies**: READY once all are COMMITTED or PUSHED (or DONE after a commit). The
worktree starts at the dependency's commit. With several dependencies it starts at
the first and merges the rest (`--no-ff`); a conflict removes the new
worktree and blocks the task. `base_commit` is HEAD after that setup, so the
task's diff, the "agent committed" check and the commit flow only see the
task's own work.

## One agent run

1. **Claim** (`dispatch.ts`): `READY|REPAIRING → RUNNING` compare-and-set. The
   `runs` table has a partial unique index allowing one `running` row per
   task. Together these make double dispatch impossible.
2. **Workspace** (`scheduler/workspace.ts`): the **main checkout** when it
   is free (`workspace/main-checkout.ts`: on the base branch at the start
   commit, clean, nothing in progress, no other task holding it, no
   dependencies/start branch, `use_main_checkout` on). The task switches it
   to `orca/T<id>` and records `home_branch`; nothing is copied or set up.
   Release (after push, or by the janitor after `remove_pushed_after_hours`
   for canceled/failed tasks, or `clean`/`delete`) stashes leftovers and
   switches back, and does nothing if the human moved the checkout to
   another branch. `removeWorktree`/`removeOrphan` refuse main worktrees.
   Otherwise `ensureWorktree` creates `<workspace_root>/<project>/T<id>`
   on branch `orca/T<id>` from the base branch (`resolveBaseRef`: the newer
   of the local branch and `<remote>/<base>`, so an unpulled local branch
   isn't used), or reuses it if it is exactly
   ours. It copies `workspace.copy_files`: files directly, directories
   (vendor, node_modules; must be gitignored) cloned asynchronously with
   `cp -c` into a temp name, then renamed. Never symlinked: PHP resolves
   `__DIR__` through symlinks, so a symlinked vendor/ would autoload the main
   checkout's app code (verified on a real Laravel app). Then it runs
   `workspace.setup_commands` once.
3. **Spawn**: the runner builds the command line. The supervisor starts it
   **detached** in its own process group, with stdout/stderr going **directly
   to log files**. The agent keeps running if orca dies.
4. **Monitor**: each tick checks that the pid is alive (with a start-time
   check against PID reuse), enforces `agent_timeout_minutes`, and updates
   `current_activity` from the log tail.
5. **Finalize** (`finalize.ts`): parse the log, then decide:
   - rate limited → `BLOCKED rate_limit` (you choose: wait or `orca retry --agent`)
   - error / bad exit → `BLOCKED agent_error`
   - HEAD moved → `BLOCKED agent_committed` (agents may not commit)
   - refused **shell** commands → `NEEDS_APPROVAL` + approval rows. Other
     refused tools (an edit outside the worktree, a web fetch) can't be run
     by orca; they are logged as `agent.tools_refused` and stay refused.
   - no changes → `BLOCKED no_changes`
   - otherwise → `VERIFYING`

   The exit code alone never means success.
6. **Verify** (`verify-step.ts`): one task per project at a time, since
   projects often share one test DB (`verification.exclusive: false` lifts
   this). The preflight (`verification/verify.ts`) always requires that the
   agent did not change test-environment files in its worktree. Then:
   - the human approved **this exact tree** with `orca verify`
     (`tasks.verify_approved_tree`): run;
   - else `verification.mode: manual`: `BLOCKED verify_manual`;
   - else (auto) the human confirmed this exact verification setup (a
     fingerprint of the verification config plus watched files like
     `phpunit.xml`), and tests don't resolve to the dev DB (gitignored
     `.env` is read from the main checkout).

   Pass → `REVIEW_READY` with the verified tree hash, then a conflict check
   (below). Fail → `REPAIRING` (resume the same session with the failure
   output), up to `max_repair_attempts`. `orca skip-verify` records the tree
   too (`verification_skipped = 1`), so the commit guard still applies.

## Scaling controls (Phase 3)

`dispatch.ts#pickTasks` and `admission.ts` decide what starts each tick:

| Control | Where | Effect |
|---|---|---|
| `max_concurrent_agents`, `max_concurrent_per_project`, project `max_concurrency` | settings / project YAML | Slots (RUNNING + VERIFYING) |
| `agents.max_concurrent.<agent>` | settings | RUNNING runs per harness |
| `agent_pauses` table | finalize (usage limit) / `orca agents pause` | No new runs of that agent until `orca agents resume`, or until `resume_at` (the limit's reset; `agents.auto_resume`), when the scheduler resumes it and retries its limited tasks |
| `max_starts_per_tick` | settings | Paces starts so load can catch up |
| `max_load_per_cpu`, `min_free_memory_mb` | settings, `supervisor/resources.ts` | Hold new starts; reason published in `scheduler_state('hold')` |

Only new starts wait. Running agents and verification are never stopped.
On macOS, "available memory" is free + inactive + speculative pages from
`vm_stat`, because `os.freemem()` counts only completely free pages.

## Conflict detection

`scheduler/conflicts.ts` + `workspace/merge-check.ts`. Each unfinished task's
current worktree is snapshotted as an unreferenced commit object (working
tree hash via a temporary index + `git commit-tree` on its base). COMMITTED
tasks use their commit. Then, per project:
- task vs. task: the files both changed; if any, `git merge-tree
  --write-tree` says whether merging conflicts. Pairs where one task depends
  on the other are skipped.
- task vs. base branch (`<remote>/<base>` if known, else local): only if
  the base moved past the task's base commit.

Read-only. No checkout, index or ref changes; `--fetch` (human-initiated)
updates the remote-tracking ref. Runs on demand (`orca conflicts`,
`orca_conflicts`) and once when a task reaches REVIEW_READY, which records a
`task.conflicts` event and notifies when there is a real conflict.

## The coordinator (`orca chat`)

```text
 you ⇄ coordinator chat (Claude Code / OpenCode, interactive)
          │ MCP: orca_create_plan, orca_status, orca_plan, orca_inbox, …
          ▼
       orca mcp ──► SQLite ◄── orca run (scheduler) ──► worker agents
```

The coordinator is not part of the scheduler. Orchestration stays
deterministic: the coordinator only writes what a human could write with
`orca task add` (tasks, grouped as a plan), and reads state. It is built by
`src/coordinator/launch.ts`:

| | Claude Code | OpenCode |
|---|---|---|
| MCP | `--mcp-config` (orca only) + `--strict-mcp-config` | `mcp.orca` in `OPENCODE_CONFIG_CONTENT` (your other MCP servers still load) |
| Prompt | `--append-system-prompt` | injected `orca-coordinator` agent, `default_agent` |
| Settings | `--setting-sources ""` (your allow rules don't apply) | per-launch config; needs `--standalone` (the background service ignores env config) |
| Repos | `--add-dir` each project, read-only | `external_directory: allow`, `edit: deny` |
| Shell | read-only allowlist; `orca *`, git writes denied; rest prompts | same rules in OpenCode syntax |
| Helpers | `--agents`: `orca-researcher`, `orca-planner` (background) | none: the chat does the work itself |

**Helpers keep the chat free.** With Claude Code, the coordinator hands
slow work to two background subagents (`coordinatorAgents` in
`launch.ts`), so you can keep talking about other things while they run:
`orca-researcher` gathers context and answers a question (brain, code,
earlier orca tasks); `orca-planner` drafts a plan and runs `orca_check_plan`,
with the same project list and task-writing rules the chat plans by
(`projectList`, `GOOD_TASKS` in `prompt.ts`).
Both are read-only: Read, Glob, Grep, orca's read tools and brain's lookups;
Edit, Write, Bash, nested agents and every orca write tool are disallowed, and
the session's own denies apply on top. They return drafts and findings; the
chat presents them labelled by topic and still creates, cancels or finishes
work only after your OK.

Plans (`plans` table, `tasks.plan_id`) are created atomically by
`actions/plans.ts`: all tasks are validated first, dependencies are given by
key (earlier tasks only, so there are no cycles) or existing task id.
`orca inbox` / `orca_inbox` (`cli/inbox.ts`) turns state into "what the
human must do" with exact commands.

Human-only commands (`cli/human-only.ts`, enforced in a commander
`preAction` hook) refuse when `ORCA=1` (workers) or `ORCA_COORDINATOR=1`.
This is defense in depth on top of each agent's permission rules.

## Earlier sessions (`sessions/`)

`sessions/claude.ts` reads Claude Code's session files
(`~/.claude/projects/<encoded cwd>/<id>.jsonl`, or `$CLAUDE_CONFIG_DIR`)
for registered repositories only, skipping sessions that were orca runs.
It keeps titles, prompts, edited files (inside the repo), the last
compaction summary and last replies; parsing is cached by size+mtime and
tolerant of unknown lines. `sessions/work.ts` answers "where is that work
now" with read-only git queries (branch merged? ahead? files still
uncommitted in the main checkout?) and suggests `start_from`. Tasks with
`start_ref` start from that branch (newest of local and remote-tracking) in
a worktree, and `orca push` may fast-forward that one remote branch.

Per-task branches (`actions/task-branches.ts`): `tasks.base_branch`
overrides the project's base for one task (hotfix from master, sprint work
from release/x). `projectForTask` returns the project config with that base
substituted, so worktree creation, main-checkout claims, verification and
conflict checks all use it; conflict checks pair only tasks with the same
base. `tasks.push_branch` is the name the human chose to push under; it
must not exist yet and is never a base branch. `workspace/branches.ts`
reads the repo's prefixes (feature/, hotfix/ ...) for suggestions and the
coordinator prompt.

## Panel

`orca panel` (src/panel) is a human UI like the CLI: it is in HUMAN_ONLY,
so it refuses to start inside agents or the coordinator. It polls the
database each second (`model.ts`), renders with Ink (`views.ts`, `app.ts`),
and its actions (`actions.ts`) call the same functions as the CLI, each
after a y/N confirmation or a line you type. Commit takes the message you
type; push takes the branch you confirm, then a y/N with the exact sha and
remote branch. An action can return a follow-up question (`ActionResult`),
e.g. "files changed after tests passed, commit anyway?". It leaves test/DB
approvals after tampering and dev-DB test runs to the CLI.
`panes.ts` routes pane operations to tmux (`TMUX` set; it wins inside Rex)
or the Rex terminal (`REX_SESSION` + `REX_BLOCK`). `rex.ts` uses the `rex`
CLI: the panel and terminal are blocks found again by label (`orca panel`,
`orca terminal`), started through `env` (Rex has no per-split environment)
so agent markers are cleared; focus comes from `rex session inspect`, the
drag-copy screen from `rex capture`.
`tmux.ts` opens it as a marked side pane (`@orca_panel`) for toggling, a
terminal pane under it (`@orca_term`, `t`), and styles that window so the
active pane is obvious: labelled top borders (`@orca_role`), a bright active
border, darker inactive panes. The look is removed when the panel closes.

## Preview (`actions/preview.ts`, `workspace/herd.ts`)

`orca preview T<id>` re-links the project's Herd site (the one serving its
repository, or `preview.site`) to the task's worktree: `herd link <name>`
run in that folder, then `herd links --json` to check the site points there
and kept HTTPS. The `previews` table (one row per project) records the task
and the folder to return to. Every removal of a task folder
(`releaseWorkspace`: clean, delete, janitor; `moveToMainCheckout`;
`removeOrphan`) calls `releaseSitesFrom` first: it ends the recorded preview
and also re-links any Herd site that `herd links` says serves that folder
(linked by hand), back to the repository. If Herd refuses it throws, so the
folder stays (the janitor retries next round);
`continueIn` moves the preview to the continuing task. Sites that serve
neither the repository nor one of its task worktrees are never touched.
Tests point `preview.herd` at a missing path, so they never reach a real Herd.

## Human-in-the-loop points

| Moment | Command | Why it needs you |
|---|---|---|
| Register project | `orca project confirm-tests` | You confirm which DB the tests touch (auto mode) |
| Tests in manual mode | `orca verify` / `orca skip-verify` | You decide per task whether tests may run |
| Agent paused on usage limit | automatic at the reset (`agents.auto_resume`), or `orca agents resume [--retry]` | The reset time comes from Claude Code's rate_limit_event |
| Agent wants a non-allowed command | `orca approve-cmd` / `deny-cmd` | Orca runs it for the agent, in the worktree |
| Rate limit | `orca retry` / `orca retry --agent claude` | Wait or switch |
| Verified work | `orca done`, `orca commit -m`, `orca reject` | You finish it (no commit), write the message, or send it back |
| Push | `orca push` | You confirm the branch name and remote |
| See it in the browser | `orca preview` / `orca move-to-main` | Re-links your local Herd site, or switches your checkout: your machine, your call |
| Cleanup of unfinished work | `orca task delete` / `orca clean` | Automatic cleanup only touches finished tasks (janitor) |

These are **CLI-only by design**. The MCP server (`src/mcp/server.ts`,
`orca mcp`) exposes read tools (including `orca_conflicts`) plus
create/cancel task, move-to-main, reject (with feedback), preview /
end preview and add / create project (`mcp/project-tools.ts`: manual
tests, commands from the repository's stack; create works only inside
`projects.roots`, validates the remote URL, and makes at most one empty
initial commit in a folder it just created, never a push), each only when
the human asks, and nothing else.
Worker agents can't reach it: Claude workers run with `--strict-mcp-config`,
and `orca mcp` exits when `ORCA=1` (set in every orca-launched process).

## Command policy

`src/policy/command-policy.ts` defines three tiers:
- **allow**: read-only commands (`ls`, `grep`, `git diff/log/show/rev-parse/ls-files/blame`, …) plus project `policy.allow` plus rules you approved with `--always` (that exact command) or `--similar` (`policy/similar-rule.ts`: same program + subcommand, e.g. `php artisan queue:failed *`; refused for programs like `rm`/`curl`/`php`, test runs, migrations, queue retries and shell redirects)
- **deny**: git writes, `sudo`, destructive DB commands, deploys
- **ask**: everything else. The headless harness refuses it, and orca turns the refusal into an approval request.

File edits are allowed only inside the worktree. For OpenCode the policy is
injected via `OPENCODE_CONFIG_CONTENT`; your global config is not touched.
For Claude Code, orca passes `--allowedTools Bash(<pattern>)…`,
`--disallowedTools`, `--permission-mode acceptEdits` (edits inside the
worktree only), `--permission-prompts none`, and `--setting-sources ""` so
your personal allow rules and hooks don't apply.
This is a guardrail, not a sandbox (see "Known limits").

## Cleanup (janitor)

`scheduler/janitor.ts` runs every 10 minutes inside the scheduler, once more
when it stops (after in-flight commands are killed), and on demand with
`orca disk --janitor`. It only touches PUSHED/CANCELED/FAILED
tasks with no live run and not busy in the tracker:
- worktree removal after `cleanup.remove_pushed_after_hours` /
  `remove_abandoned_after_days`, through `actions/cleanup.ts#releaseWorkspace`.
  That function first saves `git diff --binary <base> <working tree>` as
  `logs/T<id>/final.patch`. It deletes the `orca/T<id>` branch unless the
  branch holds a commit that was never pushed.
- log deletion after `keep_logs_days` (only once the worktree is gone)
- leftover `*.orca-copying` directories from interrupted copies

Unfinished tasks are never removed automatically; `orca inbox` flags them
stale after `stale_after_days`. Worktree folders no task owns are reported
by `orca disk` and removed only by `orca clean --orphans`.

## Recovery rules

- **Orca crashes while an agent runs**: the agent keeps writing its log. On restart the run is still `running`. If the pid is alive it is re-adopted; if it is gone, the log is parsed as usual.
- **The agent died without a final message** and orca did not see the exit: `BLOCKED interrupted`, never a guess.
- **Crash during worktree setup** (task `RUNNING`, no run row): `BLOCKED interrupted` on startup. Nothing is relaunched automatically.
- **Crash during verification**: the task stays `VERIFYING`. Verification re-runs from scratch on the next start, and leftover `running` verification rows are marked failed.
- **Worktree already exists**: reused only if git says it is registered on `orca/T<id>`. Anything else at that path is an error for you.
- **Graceful stop** (Ctrl-C/SIGTERM): orca kills in-flight verification/setup commands and leaves those tasks to be redone. Agents keep running.

## Safety measures

- Agents never run as root (`sudo` is denied, and orca runs as you).
- Each task works in its own worktree, or in the main checkout only when that is clean and on the base branch. There it never discards anything (leftovers are stashed), never removes the folder, and leaves the checkout alone once the human switches branches.
- Commit is refused if files changed after verification (compared via a git tree hash computed with a temporary index, so the real index is untouched).
- Push never forces and refuses an existing remote branch (the human-chosen `--branch` included), except the branch a task continued (`start_from`, never the base branch), and then only as a fast-forward. It pushes the exact committed sha.
- Secrets-like env vars (`*KEY*`, `*TOKEN*`, `*SECRET*`, …) are stripped from agent and verification environments. Harnesses use their own stored logins.
- The project config lives in `~/.orca/projects/`, outside the repo, so an agent can't change how its work is verified.
- Every task reaching review gets an evidence report tied to the checked tree (docs/verification.md). Fixed-rule checks on the change run before tests: no change or skipped/focused tests send the task back (counted against the repair limit); deleted tests, out-of-scope files and likely secrets keep the verdict at "needs your eyes". The verdict never rises above what orca observed; secrets found are never copied into the report.

## Known limits

- Command patterns are not a sandbox: an agent could write a script and run it. OS sandboxing is a later phase.
- Verification shares the project's test DB, so it is serialized per project unless `exclusive: false`. Orca does not create per-task databases; test DBs are set up per project by the human.
- Conflict checks compare snapshots; a running agent's work keeps changing, so re-run `orca conflicts` before merging.
- The load/memory hold is coarse (1-minute load average); `max_starts_per_tick` keeps bursts small.
- Stacked tasks push branches that include their dependencies' commits. Push or merge dependencies first.
- No dashboard or PR integration (Bitbucket PRs are created by hand).
