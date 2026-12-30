# orca

A local-first orchestrator for AI coding agents. You queue tasks; orca runs
each one with an agent (OpenCode or Claude Code) in its own git worktree, supervises the process, verifies the result with your project's
own test commands, and stops for you whenever a human decision is needed.
Those decisions are: approving a command, confirming the test database,
handling a rate limit, writing the commit message and confirming the push.

Orca does not replace OpenCode, Claude Code, tmux, Neovim or git. It runs
them for you.

## Install

Requires Node ≥ 22.18 (no build step: Node runs the TypeScript directly) and git.
The repo pins Node 26 (current LTS) in `.node-version` (`vp env pin`). If you
run `orca` in a project whose `.nvmrc` selects an older Node (e.g. 18), the
launcher re-runs itself on the pinned version via `vp env exec`; the project
keeps its own Node.

```bash
cd ~/Desktop/self/orca
npm install
npm link            # puts `orca` on your PATH
orca init           # creates ~/.orca/settings.yaml and the database
```

Check the agent works headlessly. OpenCode must be logged in to the provider
named in `agents.opencode.model` (default `openai/gpt-5.6-terra`):

```bash
opencode models | grep openai
```

## The workflow

```bash
# 1. Register a project (once). This writes ~/.orca/projects/<name>.yaml.
orca project add ~/Sites/my-app --verify "php artisan test" --verify "npm run build"

# 2. Review that YAML (setup commands, policy). Tests run on their own after
#    every task (verification.mode: auto). Before anything runs them, orca makes
#    sure they use a test database (see "Test databases" below). Prefer to OK
#    each run yourself? set mode: manual.

# 3. Queue work.
orca task add -p my-app -t "Fix login validation" \
  -d "Email validation accepts spaces; reject them and add a test" \
  -c "php artisan test passes; new test covers emails with spaces"

# 4. Start the scheduler in the background (orca chat does this for you),
#    or run it in the foreground with `orca run` (Ctrl-C stops it).
orca scheduler start

# 5. Watch, and respond when something needs you.
orca status                 # or: orca watch
orca approvals              # commands the agent wants to run
orca approve-cmd A3         # orca runs it in the task worktree, agent resumes
orca deny-cmd A4 -r "no network"

# 6. Review and ship.
orca diff T12               # or: orca open T12  (Neovim in a new tmux window / Rex tab)
orca commit T12 -m "Reject emails containing spaces"
orca push T12               # suggests a branch name; you edit/confirm it
# or, for a step of a bigger feature you commit later: orca done T12
# pushed worktrees are removed automatically after 24h (see "Cleanup")
```

## What happens to a task

```text
QUEUED (waiting for dependencies) → READY
READY → RUNNING → VERIFYING → REVIEW_READY → COMMITTED → PUSHED
                                     └─ orca done → DONE (no commit; commit/push later if you like)
           │           └─ tests fail → REPAIRING → RUNNING (same agent session, max 2 times)
           ├─ wants a command that is not allowed → NEEDS_APPROVAL → you decide → RUNNING
           └─ problem → BLOCKED (reason shown) → orca retry
VERIFYING, project in manual test mode → BLOCKED verify_manual → orca verify (run tests) | orca skip-verify (review unverified)
```

- **Agents never commit or push.** You do, through `orca commit` / `orca push`.
- **A commit is optional.** `orca done T<id>` (panel **d**) finishes a reviewed task without one: its changes stay uncommitted in its worktree (or your main checkout), you can still commit and push it later, and nothing removes it automatically. `orca clean T<id> --force` removes it (saved as a patch first).
- **Chat can look things up in brain.** With `coordinator.brain_mcp` set in `~/.orca/settings.yaml`, orca chat gets brain's read-only tools (search, get, related, recent) and uses them while planning: the ticket and its comments, earlier PRs on the same area, the Basecamp discussion behind a request. Draft plans show each task's branch name, `orca_task` shows what a next-PR task waits for, and `orca_projects` which database each Laravel project's tests use.
- **Chat stays free while work is looked up.** With Claude Code, orca chat hands slow lookups and plan drafting to read-only helper agents running in the background (`orca-researcher`, `orca-planner`), so you can discuss several things at once; each result comes back labelled with its topic, and nothing is created without your OK.
- **Triage where work arrives.** `orca triage` (or "what's new?" in orca chat) sorts new Jira, DoneDone and Basecamp items assigned to you into delegate / ask / yours / skip with reasons; orca chat drafts tasks for the ones you pick. Nothing is created or posted on its own.
- **Orca follows your playbook.** Per project, in your words: how you work, rules agents and the reviewer follow, areas never to delegate (refused), and lessons from your rejections and edits (added only when you accept them). See [docs/playbook.md](docs/playbook.md).
- **Work you do outside orca is noticed.** Push, merge or commit a task with plain git and orca updates it within minutes (`orca sync` for now); a squash merge or your own edits after review show up as a notice to confirm, never as a guess. Pull requests are followed too, from your brain store: merged, approved, changes requested, comments.
- **Orca runs the tests itself.** The agent saying "tests pass" counts for nothing.
- **Every task in review has an evidence report** (`orca evidence T<id>`, panel, `orca status`) with a verdict from fixed rules: **verified** (every criterion has machine evidence, nothing flagged), **verified, with notes**, **needs your eyes** (it says exactly what to check), or **not done** (sent back to the agent). Orca also checks the change itself: skipped or focused tests send it back; deleted tests, files outside the task's scope or anything that looks like a secret need your eyes. See "Evidence" below and [docs/verification.md](docs/verification.md).
- **Where the work happens:** in your main checkout when it's free, otherwise in its own worktree `~/agent-workspaces/<project>/T<id>`. Either way on a branch named in the repository's convention, e.g. `bugfixes/qa-120-...` (see "Main checkout or worktree").

## Commands

| Command | What it does |
|---|---|
| `orca init` | Create `~/.orca` (settings + database) |
| `orca project add <path> [--name] [--base] [--verify cmd]… [--agent] [--mode auto\|manual]` | Register a repo and write its YAML config |
| `orca project create <folder> --in <root> [--remote url] [--name] [--agent] [--alias]…` | Set up a new project in one of `projects.roots`: clone the remote if it has branches, else `git init` + origin + one empty "Initial commit" (never pushes), then register it |
| `orca project scan <dir>… [--dry-run]` | Register every git repo directly inside these folders (verify commands suggested per stack) |
| `orca project alias <name> [aliases…] [-d text]` | Other names for a project (e.g. `nw` for northwind); `-d` = one-line description for the coordinator |
| `orca project list` / `show <name>` | Projects and their config (names and aliases work everywhere `-p` is accepted) |
| `orca project remove <name> [--yes]` | Orca forgets a project (the repository is untouched). Refused while it has unfinished tasks; with task history it's archived and comes back if you add it again. In chat: "remove X from orca" |
| `orca project confirm-tests <name>` | Show which DB the tests use and confirm it (required before any test runs) |
| `orca task add -p <project> -t <title> [-d] [-c] [--check spec]… [--scope glob]… [--priority n] [--agent] [--depends-on T3,T4]` | Queue a task. `--check "test:tests/FooTest.php totals include tax"` / `"smoke:homepage …"` / `"review:…"` / `"manual:…"`: a criterion and how it's checked; `--scope app/Billing/**`: where the change belongs |
| `orca stop <id> -r <why>` | Cancel with a reason for the track record: unclear, wrong-approach, not-needed, too-big, or your words (panel **x** asks) |
| `orca playbook [show] <project>` / `draft <project>` | Your playbook per project (how you work, rules for agents, what never to delegate, lessons): show it, or draft one from the repo's history; see [docs/playbook.md](docs/playbook.md) |
| `orca playbook lessons` / `accept L<n> [-t text]` / `dismiss L<n>` | Lessons orca proposed from your rejections and edits; only accepted ones reach the playbook |
| `orca triage [--days n] [--all]` / `mine <id>` / `skip <id>` | New work assigned to you in Jira, DoneDone and Basecamp (from your brain store), sorted into delegate / ask / yours / skip with reasons; delegate in orca chat ("triage my tickets"); see [docs/triage.md](docs/triage.md) |
| `orca sync [--no-fetch]` | Look at git now for tasks you pushed, merged, committed or edited outside orca (the scheduler also does this every 5 minutes); see [docs/outside-orca.md](docs/outside-orca.md) |
| `orca pr <id>` | A task's pull request on Bitbucket (from your brain store): state, approvals, change requests, latest comments; marks it seen |
| `orca task add ... --depends-on T51 --next-pr` | The next PR of a large feature: starts now on top of T51's work, committed only after T51's PR is merged; see [docs/pull-request-parts.md](docs/pull-request-parts.md) |
| `orca project split-tests [names...] [--all] [--dry-run]` | Laravel projects: the PHP suite runs only for backend changes, and the frontend build (`npm run build`) for frontend changes; see [docs/verification.md](docs/verification.md#frontend-changes) |
| `affected: true` on a test command (project YAML) | Only the tests a change reaches run (changed tests, tests that mention the changed files); shared setup, config or untraced backend code runs everything, copy and styling nothing. See [docs/verification.md](docs/verification.md#affected-tests) |
| `evidence.screenshots` (project YAML) | Screenshot checks for UI and copy changes: orca opens a page on the local site in headless Chrome, runs the steps, attaches the screenshot (panel **i**) and checks the text. Off until enabled. See [docs/verification.md](docs/verification.md#screenshots) |
| `orca draft <id> [pr\|reply] [--regen] [--copy]` | Draft the PR description or the reply for the ticket the task came from, in the style of your past ones (panel **P** / **Y**); orca never posts. See [docs/drafts.md](docs/drafts.md) |
| `orca approvals-suggest [project] [--accept]` | Allow rules for commands you approved twice and never denied (never installs, tests or migrations) |
| `orca intake` / `show` / `approve` / `start` / `dismiss` / `run` | Autonomous intake: new tracker work assigned to you, started, drafted for your OK, or turned into a question to send (`start I3 [answers]`: skip the question, start with your answers) (per project `intake: off \| draft \| auto`); see [docs/intake.md](docs/intake.md) |
| `orca recheck <id>` | You changed a task in review after its evidence: run its tests and evidence checks again (panel **v**) |
| `orca trust [-p project] [--json]` | Track record: for each verdict, what you did afterwards (accepted as is, edited, rejected, canceled), how often "verified" was right, and freedom that record supports (allow a command you always approve, auto test mode). Orca suggests, you decide |
| `orca evidence <id> [--json]` | The task's evidence report: verdict, what to look at, evidence per criterion, orca's checks on the change, the tests that ran, and the agent's message (labeled as its claim) |
| `orca task list [-p] [-s status] [-a]` | Tasks (`-a` includes finished ones) |
| `orca task find <words…> [-p] [-s] [--days n]` | Search all tasks, finished ones too: "did the pink button on NEWS get done?" |
| `orca task show <id>` | Everything about one task: state, worktree, changes, approvals, runs, logs |
| `orca task priority <id> <n>` | Higher runs first (waiting tasks slowly gain priority) |
| `orca scheduler start \| stop [--force] \| status` | The scheduler in the background (log: `~/.orca/logs/scheduler.log`). `orca chat` starts it if it's off. Stopping it is like Ctrl-C: running agents keep going and are re-adopted on the next start |
| `orca run` | The same scheduler in the foreground, until Ctrl-C |
| `orca status [--json] [--tmux]` | Active tasks and **what each is doing right now** |
| `orca watch` | Live status table |
| `orca logs <id> [-f] [--run n] [--verify] [--raw]` | Agent output (readable), or verification output |
| `orca events <id>` | Full timeline of a task |
| `orca diff <id> [--stat]` | Changes vs. the base commit (includes new files) |
| `orca open <id> [--print]` | Open the worktree in `$EDITOR`/nvim (new tmux window / Rex tab inside one) |
| `orca approvals` | Commands waiting for you |
| `orca approve-cmd <A-id> [--always \| --similar]` | Run the command in the worktree, report back to the agent. `--always` allows that exact command for the project from now on; `--similar` allows the same program + subcommand (e.g. `php artisan queue:failed *`) and offers to run the waiting ones it covers |
| `orca deny-cmd <A-id> [-r reason]` | Refuse; the agent is told and continues |
| `orca verify <id> [--yes] [--db name]` | Run the tests once for a task waiting on your OK (only the code as it is now) |
| `orca skip-verify <id> [-r reason]` | Send that task to review without tests (shown as NOT verified) |
| `orca conflicts [-p project] [-t id] [--fetch]` | Files unfinished tasks both change, and whether merging would conflict (also vs. the base branch) |
| `orca agents` | Agents: active / paused / disabled, running count, rate-limited tasks |
| `orca agents pause <agent> [-r]` / `resume <agent> [--retry]` | Stop / restart scheduling an agent; `--retry` also retries its usage-limited tasks |
| `orca checked <id>` | You did a finished task's manual checks: takes them off your **check later** list (inbox, panel). Or tell orca chat ("I checked T41") |
| `orca reject <id> "<feedback>"` | Send work in review (or done) back to the same agent session; panel key **R**, or ask `orca chat` |
| `orca retry <id> [--agent opencode\|claude] [--fresh] [-m text]` | Resume a BLOCKED/FAILED/CANCELED task; `--agent` switches harness (e.g. after a rate limit) |
| `orca stop <id> [--delete [--force]]` | Cancel; stops the agent's whole process group, keeps the worktree. `--delete` also removes it (like `task delete`) |
| `orca done <id>` | Finish a reviewed task without committing (it stays uncommitted; commit/push later if you want), or a committed one you pushed or merged yourself (orca won't push it); panel key **d** |
| `orca commit <id> [-m msg] [--force]` | Commit with your message (refused if files changed after verification); works in review or after `done` |
| `orca finish <id> [-m message]` | Personal projects, after your review: commit (drafted message), get it into the base branch (push it, or merge the task's branch), run `finish.after`. Panel: **f**. Work projects refuse (PRs: commit + push). `orca chat` can do it when you say the tasks are good (`orca_finish_task`) |
| `orca merge <id> [-m message]` | Personal projects: commit if needed, merge the task's branch into the base branch (merge commit), push it, run `finish.after` (docs/auto-finish.md) |
| `orca push <id> [-b branch] [--yes]` | Confirm the branch name and remote, then push (never force; an existing branch only when the task continued it, as a fast-forward) |
| `orca preview <id>` / `orca preview --off [-p project]` | Serve your local site (Herd) from a task's worktree at its usual URL, and back; panel key **b**. `orca preview` lists what is previewed |
| `orca move-to-main <id> [--yes]` | Move a task from its worktree into your main checkout (see it on your local site); panel key **o** |
| `orca clean <id> [--force] [--delete-branch]` | Remove a finished task's worktree now (changes saved as `final.patch` first) |
| `orca clean --orphans` | Remove worktree folders no task owns |
| `orca task delete <id> [--force]` | Stop a task, save its changes as a patch, remove its worktree and branch (history kept) |
| `orca disk [--sizes] [--janitor]` | Worktrees, when each is auto-removed, orphans, logs; `--janitor` cleans up now |
| `orca chat [--agent claude\|opencode] [-c \| -r [id]] [--print]` | Start the coordinator: one chat that plans and tracks tasks (see below). `-c` continues the last chat; `-r` picks an earlier one (or reopens it by session id), always with orca's tools attached. Reopen orca chats this way, not with `claude --resume`, which starts without orca's tools and prompt |
| `orca inbox [--json]` | Everything waiting on you, with the command to run |
| `orca sessions [words…] [-p project] [--days n]` / `orca sessions show <id>` | Earlier Claude Code sessions you ran outside orca: what they did and where their work is now |
| `orca task add … --start-from <branch>` | Continue an existing branch instead of starting from the base branch |
| `orca task add … --no-tests` | Go to review without running tests (shown as not verified) |
| `orca panel` / `orca panel toggle` | Live side panel (pane on the right with toggle, in tmux or the Rex terminal) |
| `orca task add … --base <branch> --branch <name>` | Start from another branch (e.g. `master` for a hotfix) / push under your branch name (e.g. `hotfix/fix-mail`) |
| `orca plan list [-a]` / `show <P-id>` / `cancel <P-id>` | Plans: tasks created together for one request |
| `orca mcp` | MCP server for Claude Code / OpenCode (used by `orca chat`) |

Every listing command accepts `--json`.

## Evidence: can you trust that it's done?

When a task reaches review, orca writes `~/.orca/logs/T<id>/evidence.json`
for the exact code it checked (if the worktree changes later, `orca evidence`
says the report no longer applies). It contains:

- **Criteria**, each with how it's checked. `test` criteria name a test the
  agent must add or change. The criterion is **proven** when orca shows that
  test *failing on the starting code and passing on the agent's*: it runs
  the project's verification commands in a temporary checkout of the
  starting code (once per starting commit, cached), then again with only the
  agent's test files added. A test that passes without the change proves
  nothing (*unchecked*); if the starting code already fails, it's only
  *supported* (a note). Per project: `evidence.before_after` (criteria per
  task, default 3, 0 = off). A failing command is re-run once; passing then
  is reported as **flaky** (`evidence.rerun_failed`). Plain-text criteria
  count as manual.
- **An independent reviewer**: the *other* harness (Claude reviews
  OpenCode's work and the other way round), read-only, in a temporary
  checkout. It gets the task, the diff and orca's evidence, never the
  working agent's own story, and must answer per criterion with a file:line.
  A cited "met" confirms a `review` criterion; "not met" or a serious concern
  makes it **needs your eyes**; it can never raise a verdict otherwise.
  `manual` criteria always stay for you. Per project: `evidence.review: off`.
  Before you see it, "not met" or a high concern goes back to the agent
  once: it checks each finding, fixes the real ones, says why for the rest,
  and the tests and the review run again with its reply. What's still open
  is on your card. Per project: `evidence.review_fixes` (rounds, default 1; 0: off).
- **Smoke checks** for behavior a test can't show: commands *you* write in
  the project config, run in the task's worktree after its tests pass. A
  `smoke` criterion names one; files it writes to `$ORCA_EVIDENCE_DIR`
  (a screenshot, a response) are attached to the report:
  ```yaml
  evidence:
    smoke:
      - name: homepage
        description: home page renders
        command: php artisan serve --port=8765 & sleep 2; curl -fsS localhost:8765 > "$ORCA_EVIDENCE_DIR/home.html"; kill %1
  ```
- **Checks on the change** (fixed rules, no model): no changes or skipped /
  focused tests → **not done**, sent back to the agent before any test runs;
  deleted tests, files outside the scope, a likely secret → **needs your
  eyes**; removed assertions, ignore comments, lockfiles, migrations,
  env/config, CI, snapshots, TODOs, a very large change → **notes**.
- **Tests** that ran (or why not), and **the agent's message**, shown as its
  claim and never counted as evidence.

**Track record.** Every decision you make on a task with a verdict is
recorded; `orca trust` shows how often "verified" held up per project, and
only then suggests more freedom (each step yours to take).

**Spec check.** Before a task is created, fixed rules look at it: no
checkable criteria, too many, a scope that matches nothing or half the repo,
files named that don't exist, overlap with an unfinished task (warnings,
`orca task add` asks), or a smoke check the project doesn't have (refused).
`orca chat` runs the same check on every plan before showing it to you.

`orca chat` writes criteria as checks and a scope when it plans; with the
CLI use `--check` and `--scope`. **Verified** needs every criterion proven
(tests) or confirmed by the reviewer with a citation; a task with `manual`
criteria or no criteria is at best "needs your eyes": that's honest, not a
failure.

## Choosing an agent and handling usage limits

Each project has a `default_agent` (claude unless you choose otherwise); override per task with `--agent opencode`.
When an agent hits its usage limit the task becomes `BLOCKED rate_limit`,
**orca pauses that agent** (its other tasks wait in READY instead of hitting
the same limit), and you get a notification. Claude Code says when the
limit resets: orca **resumes the agent and retries its tasks by itself** two
minutes after that (`orca agents` shows when). When the harness doesn't say
(OpenCode), orca tries again after `agents.limit_retry_minutes` (60). Set
`agents.auto_resume: false` to always decide yourself. Meanwhile you can:

```bash
orca agents                         # who is paused, running, rate limited
orca agents resume opencode --retry # limit reset: resume the agent and its limited tasks
orca retry T12 --agent claude       # or switch one task: fresh session in the same worktree
```

`orca agents pause claude` pauses an agent by hand. To cap how many runs an
agent may have at once (useful on a basic plan), set
`agents.max_concurrent: { claude: 1 }` in settings.

## Dependencies

```bash
orca task add -p my-app -t "Add billing model" ...                  # T3
orca task add -p my-app -t "Billing API" --depends-on T3 ...        # T4: QUEUED
```

T4 waits until T3's tests passed, or you skipped them (`orca skip-verify T3`,
**s** in the panel). You don't commit T3 or mark it done for this. It then **continues in T3's worktree and branch**, on
top of T3's work, which is still uncommitted. T3 becomes `CONTINUED` ("continued
in T4"). Review, commit and push the feature once at the end, from the last
task: `orca diff T4` and `orca commit T4` include T3's changes too. If you
had already committed T3, T4 continues on top of that commit, and its diff
shows only its own changes. A chain works the same way: a task depending on
T3 after T4 took over waits for T4.

Only the **last step asks for your review**. A step whose next step will
carry its work on passes quietly: no "ready for review" notification, no
local preview, no inbox item; the panel lists it under WAITING ("step
passed; T4 carries it on"). The last step's notification and review card
cover the whole feature: the card lists how each earlier step came out
(`orca evidence T3` for details). On a personal project with automatic
finish, the feature is committed and pushed once, at the end, and only if
every step was plain "verified". Fan-in (several dependencies) and next-PR
tasks still wait for your commit, so their dependencies are review points.

With **several** dependencies, a task can't share one worktree: it waits
until all of them are **committed**, and its new worktree starts from their
commits (merged; it blocks if they conflict). If a dependency is canceled or
fails, the dependent becomes `BLOCKED dependency_failed`. Fix the
dependency, then `orca retry` the dependent to re-queue it.

## Branches

A task starts from the project's `base_branch` (usually `develop`) unless
you say otherwise. Two per-task choices, from the CLI or by telling the
coordinator:

```bash
orca task add -p acme -t "Remove the QC test mailer" --base master --branch hotfix/acme-qc-mail
```

- `--base`: start from (and compare against) another branch: `master` /
  `main` for a hotfix, `release/<sprint>` for work within a sprint. The
  diff, conflict checks and the main-checkout rule use that branch. A task
  that depends on another must have the same base.
- `--branch`: the branch the task works on, e.g. `hotfix/acme-qc-mail`.
  Orca creates it (in your checkout when it is free, else in a worktree)
  and `orca push` pushes it under the same name. It must be new, never a
  base branch, and it stays after the push. **Personal projects** (inside
  `projects.direct_roots` in settings, e.g. `~/Desktop/self`, or with the
  project's `workspace.direct: true`) work directly on their base branch in
  your checkout instead, and push it as a fast-forward; a task that names a
  branch still gets that branch. With `projects.auto_finish: true`, those projects
  finish plain "verified" tasks by themselves (commit, push, `finish.after`);
  see [docs/auto-finish.md](docs/auto-finish.md). Without it, orca names the
  branch in the repository's own convention when the task is created: the
  prefix its branches use for fixes or features (`bugfixes/`, `features/`,
  `feature/` ...), the ticket key the way its branches write it
  (`ACME-1202`, `qa-118`), and the title, e.g.
  `bugfixes/qa-120-navigation-breaks-on-the-address-page`. The task works
  on that branch from the start and `orca push` uses it (a branch orca
  named is deleted locally once pushed, like its old `orca/T<id>` ones);
  change it with `orca push T12 -b <name>`.

The coordinator sees each project's prefixes in use and proposes names that
follow them.

## The coordinator: talk to one agent (`orca chat`)

Register your repos once, and give them the names you actually use:

```bash
orca project scan ~/Desktop/work ~/Desktop/self   # every git repo inside, once
orca project alias northwind nw -d "Northwind demo store"
```

`orca chat` works from any directory. Ask "change the primary button colour
on NEWS to pink" and it resolves the project by name or alias, any case.
Close it, come back later, and ask "is the NEWS button change done?": state
lives in orca's database, and the coordinator searches past tasks
(`orca_find_tasks`). The UI is the agent's own terminal UI. For OpenCode's,
use `--agent opencode` or set `coordinator.agent: opencode` in settings.

```bash
orca chat             # coordinator (Claude Code; --agent opencode also works)
orca chat -c          # continue the previous coordinator conversation
orca chat --no-scheduler   # don't start the scheduler if it's off
orca scheduler stop   # the scheduler keeps running after chat; this stops it
```

`orca chat` starts the scheduler in the background when it isn't running,
so tasks keep going after you close the chat.

The coordinator is an interactive Claude Code or OpenCode session with:
- orca's MCP tools,
- read access to every registered repository,
- a prompt that makes it a planner.

You describe what you want ("add CSV export to invoices in my-app"). It
reads the code, proposes a plan (tasks, files, acceptance criteria,
dependencies) and, once you say OK, creates it as plan `P3` with tasks
`T12…`. To register a new repository, just ask ("add
~/Desktop/work/brain as brain"): `orca project add` itself refuses
inside the chat, `!` commands included, since they run in the
coordinator's shell. To start a brand-new one, say e.g. "set up a new
project called notes in work, remote git@github.com:me/notes.git":
it makes the folder in one of `projects.roots` (settings), clones the
remote if it already has branches, otherwise runs `git init`, adds the
remote and makes one empty "Initial commit". It never pushes; it tells you
the `git push -u origin main` to run. Create the repository on GitHub /
Bitbucket yourself first. A Claude coordinator reads the new repository after
a restart (`orca chat -c`). Later, ask it things like "how is P3 doing?", "what's blocked?" or
"what do I need to do?". It answers with the exact commands to run
(`orca inbox` shows the same list in your terminal).

Creating and canceling tasks/plans is pre-allowed in its Claude Code
permissions: it only does so after you agreed in the chat, and Claude
Code's auto-mode check (which can't see that agreement) would otherwise
block the call. Everything after that still goes through you.

What it **can't** do, by construction:
- Edit files: Edit/Write are disabled, OpenCode `edit: deny`.
- Run `orca …` or git write commands: denied by its shell rules.
- Approve, verify or skip tests, pause or resume agents, or commit and
  push anything but a personal project's tasks you said are good. Those commands refuse to run when started from an agent.
  It can retry a stopped task when you ask (`orca_retry_task`), except one
  waiting on a test decision or with its agent's own commits.

Creating or cancelling tasks asks for your permission in the chat (Claude).

Nothing in your global Claude/OpenCode config is changed. Claude gets
everything as flags and runs without your personal settings and MCP servers
(like the workers). OpenCode gets an injected `orca-coordinator` agent and
runs `--standalone`. `orca chat --print` shows the exact command.

```bash
orca inbox                 # everything waiting on you, with commands
orca plan list             # plans and their progress
orca plan show P3          # tasks of a plan, dependencies, what each is doing
orca plan cancel P3        # cancel its unfinished tasks
```

### Continuing an earlier Claude Code session

Sessions you ran with Claude Code directly (not through orca) are readable
too, for registered projects. Ask the coordinator "find the auto loader
animation session from before, we'll continue from there: …". It:

1. searches them (`orca_find_sessions`: title, your prompts, branch, changed files),
2. reads the one you mean (`orca_session`): what you asked, what changed,
   Claude's last summary, and **where the work is now**:
   - on a branch, not merged: the task continues that branch (`start_from`),
     and `orca push` adds the new commit on top of it (fast-forward only),
   - merged: the task starts from the base branch,
   - uncommitted in your main checkout: it asks you to commit or push first,
     because a task can't see uncommitted work,
3. plans the task with the old context plus your update.

The old session itself isn't reopened: it is tied to your main checkout and
your personal Claude settings. `orca sessions show <id>` prints the
`claude -r <id>` command if you want it. Session text is treated as data
(never as instructions), and secrets in it are not copied into tasks.

```bash
orca sessions -p acme loader       # find it yourself
orca sessions show 7a108102        # what it did, where its work is
```

### MCP from your own Claude Code / OpenCode sessions

You can also add `orca mcp` to your normal sessions:

```bash
claude mcp add --scope user orca -- orca mcp     # after npm link
```

```jsonc
// OpenCode: ~/.config/opencode/opencode.jsonc
{ "mcp": { "orca": { "type": "local", "command": ["orca", "mcp"] } } }
```

Tools: `orca_status` (includes held starts and paused agents), `orca_task`,
`orca_task_log`, `orca_approvals` (read-only), `orca_conflicts`,
`orca_inbox`, `orca_find_tasks`, `orca_plans`, `orca_plan`, `orca_projects`, `orca_create_plan`,
`orca_create_task`, `orca_cancel_task`, `orca_move_to_main` (only when you ask;
same checks as `orca move-to-main`), `orca_reject_task` (sends work in review
back to its agent with feedback, when you ask or agree with the feedback),
`orca_preview_task` / `orca_end_preview` (your local site serves a task's
worktree, and back; when you ask, e.g. "preview T4" … "done testing"),
`orca_create_project` (sets up a new project in `projects.roots`, see
`orca chat`; one empty initial commit, never a push), `orca_add_project` (registers a repository when you ask, e.g. "add
~/Desktop/work/brain": tests in auto mode on a test database, test commands suggested
from the stack; the model can't pass commands, auto mode or setup),
`orca_retry_task` (puts a stopped task back to work when you ask: timeout,
agent error, no changes...; never one waiting on a test decision or with
its agent's own commits), `orca_finish_task` (personal projects: when you
say reviewed tasks are good, commits and merges them like `orca finish`, a
stack of PRs in order; work projects refuse).

**By design, it cannot approve commands, confirm or run/skip tests,
pause/resume agents or clean up, and it commits and pushes only personal
projects' reviewed tasks, on your word.** Those stay in your terminal.
Orca's own worker agents can't use it either: Claude workers run with
`--strict-mcp-config`, and `orca mcp` refuses to start inside any
orca-launched process.

## Main checkout or worktree

A task works **in your main checkout** when it is free, so there's nothing
to copy and your local site (Valet/Herd) shows the change right away.
"Free" means all of:
- on the task's base branch (e.g. `develop`; `master` for a `--base master` task), at the commit a task would start from
  (not behind `origin/develop`),
- no uncommitted or untracked changes, no merge/rebase in progress,
- no other task using it, and the task has no dependencies or `--start-from`.

Otherwise the task gets its own worktree as before (that's every task while
you have work in progress there). The task switches the checkout to
its own branch (named in the repo's convention); when you push, it switches back to the base branch right away.
A canceled/failed task gives it back after 24 h (or `orca clean T<id>
--force`). `orca inbox` lists tasks still holding it. Orca never discards
anything there: leftover changes are stashed (`git stash list`) and saved
as `final.patch`. If you switch the checkout to another branch yourself,
orca leaves it alone. If you edit files while a task works there, your
edits become part of its diff (and a change after verification blocks the
commit until it is verified again).

Turn it off per project with `workspace.use_main_checkout: false`.

**Moving a task there later.** A task that got a worktree (your checkout was
busy) can be moved into your main checkout once it has stopped (waiting for
approval, blocked, in review, committed, failed or canceled), so your local
site shows it: `orca move-to-main T4`, or **o** in the panel. Your checkout
must be on a branch, clean, and not used by another task. Orca saves the
task's changes as `final.patch`, switches your checkout to the task's branch
(e.g. `orca/T4`), puts the task's files there as uncommitted changes (exactly
as they were in the worktree, so its test result still counts), and removes
the worktree. From then on it is a main-checkout task: approved commands, the
agent and the tests run there, and your checkout goes back to the branch it
was on when you push. Claude sessions are copied along so the agent can
resume.

## Previewing a task in your browser (`orca preview`)

Your local site (Laravel Herd, e.g. `https://shop.test`) serves your
main checkout. To look at a task that works in a worktree without moving it:

```bash
orca preview T4        # https://shop.test now serves T4's worktree
orca preview --off     # back to your main checkout
```

Or ask `orca chat`: "preview T4 for me" … "done testing, turn it off".
(**b** in the panel does both; the panel header shows `◉ shop.test → T4`
while a preview is on.) Orca re-links the **same site name** to the
worktree (`herd link <name>`, run there), so the URL, HTTPS, cookies
(`SESSION_DOMAIN`) and links from your other local sites all keep working,
and git is not touched: the agent can keep working while you click around.

- One preview per project; previewing another task switches to it.
- Orca finds the site linked to the project's repository (or set
  `preview.site` in the project config) and never changes other sites.
- **Any removal of a worktree points Herd back first**: `orca clean`,
  `orca task delete` / `stop --delete`, the janitor, `orca clean --orphans`
  and move-to-main. Orca also asks Herd which sites serve that folder, so a
  site you linked there by hand goes back too. If Herd refuses, the folder
  is kept (the janitor retries). When a dependent task continues in the
  worktree, the preview follows that task.
- The worktree uses the same `.env`, so the **same database**: migrations a
  task adds change your dev DB once you run them.
- Front-end assets are the `public/build` copied when the worktree was
  created. If the task changed front-end files, orca says so: run
  `npm run build` in the worktree (**t** in the panel opens a terminal there).
- The herd CLI is found on PATH or in the Herd app; set `preview.herd` in
  `~/.orca/settings.yaml` otherwise. Human-only, like move-to-main.

## Node version in task worktrees

Tasks use the current Node LTS by default, even when the project pins an
older one (`.nvmrc`, `package.json` engines). Change it per project in
`~/.orca/projects/<name>.yaml`:

```yaml
workspace:
  node_version: lts       # default; or "18", "20.11.0" for projects that need it,
                          # or "project" to keep the project's own pin
```

This needs vite+ (`vp`). Orca passes `VP_NODE_VERSION` to everything it
runs for the task (agent, setup, tests, approved commands, the panel's `t`
terminal), and writes an untracked `.node-version` (the exact version) into
its worktrees for shells you open there. That file is listed in the repo's
`.git/info/exclude`, so it never shows in diffs or commits. Your main
checkout keeps its own Node; a task working there only gets the variable.

## Cleanup

Each task's worktree holds a full checkout plus cloned `vendor/` and
`node_modules/`. Clones share disk with your main checkout until files
change, but folders still pile up. The scheduler cleans up every 10 minutes
and once more when it stops, **only finished tasks**:

| Task | Removed after | What happens |
|---|---|---|
| PUSHED | 24 h | Worktree and `orca/T<id>` branch removed (the commit is on the remote) |
| CANCELED / FAILED | 7 days | Changes saved to `~/.orca/logs/T<id>/final.patch` (`git apply` it to recover), then worktree removed. Branch kept only if it holds a commit never pushed |
| any finished | 30 days | Logs and the saved patch deleted |

Tasks still waiting on you (review, blocked, approvals) are **never**
removed automatically. After 7 idle days `orca inbox` marks them stale and
suggests `orca task delete T<id>`. `orca stop T<id> --delete` cancels and
deletes in one step. While the scheduler is stopped nothing is cleaned; it
catches up on its first pass after starting. Change the limits under `cleanup:` in
settings (0 disables each). `orca disk` shows what's left and when it goes.

## Where things are stored

```text
~/.orca/
  settings.yaml          global settings (concurrency, timeouts, enabled agents, model)
  orca.db                SQLite: projects, plans, tasks, runs, approvals, verifications, events, agent pauses
  coordinator/           working directory of `orca chat` sessions
  projects/<name>.yaml   per-project config (outside the repo, so agents can't change it)
  logs/T12/
    run-<ts>/agent.jsonl         full agent event stream
    run-<ts>/agent.stderr.log
    verify-<ts>-1.log            verification output
    approvals/A3.log             output of approved commands
    setup.log                    worktree setup commands and directory copies
    final.patch                  saved changes of a removed worktree (if any)
~/agent-workspaces/<project>/T12   the task worktree (branch orca/T12)
```

You can query the database read-only: `sqlite3 ~/.orca/orca.db 'select id,status,title from tasks'`.

## Settings (`~/.orca/settings.yaml`)

```yaml
scheduler:
  max_concurrent_agents: 1        # raise once you trust it
  max_concurrent_per_project: 1
  max_repair_attempts: 2
  agent_timeout_minutes: 30
  verification_timeout_minutes: 20
  max_starts_per_tick: 2
  max_load_per_cpu: 2             # 0 disables
  min_free_memory_mb: 1024        # 0 disables
workspace_root: ~/agent-workspaces
agents:
  enabled: [opencode, claude]     # remove one to disable it
  max_concurrent: {}              # e.g. { claude: 1 }
  opencode:
    model: openai/gpt-5.6-terra
    variant: medium               # reasoning effort: -m model#variant ("" = OpenCode's default)
  claude:
    model: claude-opus-5-5        # also used by orca chat; an alias like sonnet works too
    effort: medium                # task agents: claude --effort (low … max)
cleanup:                          # automatic, finished tasks only; 0 disables
  remove_pushed_after_hours: 24
  remove_abandoned_after_days: 7  # changes saved as a patch first
  keep_logs_days: 30
  stale_after_days: 7             # inbox flag for idle tasks waiting on you
coordinator:
  agent: claude                   # orca chat's default UI: claude | opencode
projects:
  roots: []                       # folders new projects may be created in, e.g. [~/Code]

notifications:
  macos: true                     # pop-up when a task needs you
```

**Worktree dependencies.** A fresh worktree has only committed files. So
orca copies what the app needs from your main checkout (`workspace.copy_files`,
filled in by `project add`/`scan`): `.env` and `.env.testing` for Laravel,
and `vendor/`, `node_modules/` and `public/build/` (Vite's built assets;
without them Laravel pages fail with "Vite manifest not found") when they
exist and are gitignored. Directories are cloned copy-on-write on macOS
(about 2–10 s, almost no extra disk). None of this happens when the task
uses your main checkout. If tests still can't run
in a worktree (data or migration dependencies), set `verification.mode: manual`
and use `orca skip-verify` / test in your own environment.

**Base branch.** `project add`/`scan` pick `develop` if it exists, else the
remote's default branch, else main/master; change `base_branch` in the
project YAML. A task starts from the newer of the local branch and
`origin/<base>` (as of your last fetch), so a local branch you haven't
pulled doesn't make tasks start from old code.

Per-project config: see [`examples/project.yaml`](examples/project.yaml)
(test DB env, files to copy into worktrees, setup commands, extra
allow/deny rules).

## Test databases (Laravel and others)

`RefreshDatabase` wipes whatever database the tests connect to. Each project
picks one of two modes (`verification.mode` in its YAML). New projects
start in **manual**; switch to auto yourself once tests are safe to run
unattended. A single task can also skip tests: `orca task add … --no-tests`,
or tell the coordinator "don't run tests" (it goes to review marked unverified).

**auto**: orca runs the tests after every agent run. Use it when tests have
their own database (`.env.testing`, `phpunit.xml`, `verification.env`) or
don't touch a database at all. Orca:

1. Detects the test DB from `phpunit.xml`, `.env.testing` and `.env`, and refuses to confirm if it equals your dev DB.
2. Requires `orca project confirm-tests` once. If you edit the verification config or a watched file (`phpunit.xml`, `.env.testing`, …), you have to confirm again.
3. Refuses to verify if the **agent** changed those files in its worktree.
4. Forces `verification.env` (e.g. `DB_DATABASE: my_app_testing`) into the agent's and the tests' environment.
5. Verifies one task per project at a time, because the test DB is shared. Set `verification.exclusive: false` for DB-free tests to verify in parallel.

**manual** (the default): tests run only with your OK. When the agent finishes, the task
waits (`BLOCKED verify_manual`) and you choose:

```bash
orca verify T12        # shows the commands and the DB they will use, then runs them once
orca skip-verify T12   # review without tests; status and commit show it as NOT verified
```

`orca verify` covers only the code as it is at that moment. If the files
change, orca asks again. If the tests resolve to your dev DB, you must type
the database name to run them. Repairs after a failed run also come back
to you before the next run. When the project gets a test DB, set
`mode: auto` and run `orca project confirm-tests`.

The same applies to commands the agent asks for: approving something like
`php artisan test` when orca can't vouch for the test DB asks you to accept
the risk (`--tests-ok`).

## Running many tasks

```yaml
# ~/.orca/settings.yaml
scheduler:
  max_concurrent_agents: 6
  max_concurrent_per_project: 3   # and max_concurrency in each project YAML
  max_starts_per_tick: 2          # pace starts so load can catch up
  max_load_per_cpu: 2             # hold new starts while the machine is busy (0 = off)
  min_free_memory_mb: 1024        # ...or low on memory (0 = off)
agents:
  max_concurrent: { claude: 1, opencode: 3 }
```

When starts are held, `orca status` says why and the tmux line shows `(held)`.
Running agents are never stopped.

**Conflicts.** Parallel tasks can edit the same files. `orca conflicts`
compares every unfinished task's work with the others in its project, and
with commits that landed on the base branch since the task started. It uses
`git merge-tree` and touches no checkout. "Overlap, merges cleanly" is
informational; "CONFLICT" means the two can't both be merged as they are.
When a task becomes ready for review, orca runs this check for it and
notifies you about real conflicts. `--fetch` updates the remote base branch
first.

## The panel (`orca panel`)

A live side panel in your terminal: what needs you, what is running, what
waits, and what finished today. It reads orca's database every second; no
agent is involved.

```
╭──────────────────────────────────────────╮
│ ◆ orca                       ● scheduler │
│ 2 need you · 1 running · 1 waiting       │
╰──────────────────────────────────────────╯
 NEEDS YOU 2
▌◆ T1 acme Remove the QC test mailer approve
▌   agent wants to run: php -l config/mail.php
 ● T2 news Pink primary button        review
    verified; review, then: orca done T2 (or orca commit)
 RUNNING 1
 ⠹ T3 blog Rates loader fade         running
    editing RatesLoaderComponent.vue
```

- **Days and sections:** **TODAY** (needs you, running, waiting, done,
  canceled) and **YESTERDAY** (done and canceled yesterday, plus anything
  that has needed you since before today, so nothing waiting on you drops
  off). Every heading opens and closes: select it and ⏎, or click it.
  YESTERDAY and the CANCELED sections start closed (a closed heading lists
  what is inside, e.g. `▸ CANCELED 5  T7, T4, T5…`); everything else starts
  open. Older finished tasks: `orca task list --all`. Canceled tasks never
  count as "needs you"; one that still holds your main checkout says so on
  its row (it is given back after 24 h, or `orca clean T<id> --force`), and
  **r** retries one.
- **Moving and scrolling:** ↑↓ / j k move through tasks (in an open task:
  scroll), PgUp/PgDn or space by a page, Home/End to the top/bottom. The
  mouse works too: the wheel scrolls, a click selects a task and a click on
  the selected one opens it. Click and drag to copy text (in tmux or Rex): the
  selection is highlighted and goes to your clipboard (and tmux's paste
  buffer) when you let go. Elsewhere, hold Shift (Option in iTerm2) to
  select with the terminal instead.
- The key hints at the bottom wrap onto more lines in a narrow pane, so
  every key for the selected task is listed.
- **⏎** opens a task: what it needs (with the exact commands), what the
  agent said, changed files, test results, a timeline and the task text.
  **g** shows the diff in your pager, **G** opens the task's folder in
  GitHub Desktop (like `open -a "GitHub Desktop" .`) for a nicer diff view,
  **esc** goes back. Set another app, or `null` to hide **G**, with
  `panel.diff_app` in `~/.orca/settings.yaml`.
- Actions, each confirmed with **y**: **a** approve / **d** deny the next
  command, **A** approve it *and similar ones from now on* (same program +
  subcommand, e.g. `php artisan queue:failed *`; it then offers to run the
  other waiting ones it covers), **v** run tests once / **s** skip tests (`orca skip-verify`),
  **r** retry, **x** cancel, **c** copies the command for the selected item.
- **R** sends a reviewed task back to its agent: type what should change,
  ⏎, then **y**.
- **d** on a reviewed task marks it done without a commit (then **y**); it
  moves to the done list and **m** still commits it later.
- **m** commits a reviewed (or done) task: type the message, ⏎. **p** pushes a
  committed one: confirm or edit the branch, ⏎, then **y** after checking
  the sha and remote branch. **esc** cancels either.
- **b** previews the task in your browser: your local site serves its
  worktree at the usual URL (see "Previewing a task"); **b** again switches
  back to your checkout.
- **t** (tmux / Rex) opens a terminal under the panel in the task's worktree (or
  the project folder); pressing it again on another task `cd`s that
  terminal there.
- Test runs that resolve to your dev DB, and approvals after the agent
  changed test environment files, stay terminal commands; the panel shows
  the command.
- New items ring the terminal bell (tmux marks the window) and show at the
  bottom, so a missed notification stays visible until you act.

**In tmux or the [Rex terminal](https://www.superlogical.com/rex)**, `orca
chat` opens it on the right automatically (`--no-panel` to skip), and
`orca panel toggle` opens or closes it next to the pane you run it in.
Toggle it with a key: in tmux, add to `~/.tmux.conf`

```tmux
bind-key a run-shell "orca panel toggle"
```

and press `prefix a`. In Rex, add an action to `init.lua` (`rex config
reload` after):

```lua
rex.action{
  name  = "orca_panel",
  title = "Toggle orca panel",
  run   = function(ctx)
    -- The Rex server's PATH is bare (/usr/bin:/bin…): add where orca and node live.
    local path = os.getenv("HOME") .. "/.vite-plus/bin:/opt/homebrew/bin:/usr/local/bin:" .. (os.getenv("PATH") or "/usr/bin:/bin")
    local r, err = rex.exec({ "orca", "panel", "toggle" }, { env = {
      REX_SESSION = ctx.session_id, REX_BLOCK = ctx.block_id, TMUX = false, PATH = path } })
    if err ~= nil then error(err, 0) end
    if not r.ok then error(r.stderr, 0) end
  end,
}
rex.bind("cmd+shift+o", "orca_panel")
```

Inside the panel, **z** zooms it to the full window and back, **q** closes
it. Elsewhere, run `orca panel` in a terminal split. In Rex the panel and
terminal are blocks labelled `orca panel` / `orca terminal`; the window
styling below is tmux only.

In tmux, while the panel is open, every pane in that window is labelled on its top
border (`orca chat`, `orca panel`, `terminal`), the active one highlighted
(`▶`) with a bright border, and inactive panes are slightly darker. The
panel's own header turns into a double border with `▶ orca` while you are in
it.

## tmux status bar

```tmux
# ~/.tmux.conf
set -g status-interval 5
set -g status-right '#(orca status --tmux) | %H:%M'
```

This shows `orca ▶2 ⏸1 ✓3 ✗0`: ▶ running, ⏸ waiting on you (red when > 0),
✓ ready for review, ✗ failed. `(off)` means the scheduler isn't running,
`(held)` that new starts wait for CPU/memory, `(paused: claude)` that an
agent is paused.

## Agents

| Agent | Status | Notes |
|---|---|---|
| OpenCode | ✅ | Policy injected per run; your OpenCode config is untouched |
| Claude Code | ✅ | Runs with your login but **without** your personal allow rules, hooks or MCP servers; edits limited to the worktree |
| Codex | not planned | Its sandbox can't distinguish "blocked" from "failed" (see `docs/harness-notes.md`) |

## Development

```bash
npm run check     # typecheck + lint (max 500 lines/file) + tests
```

Read [`AGENTS.md`](AGENTS.md) and [`docs/architecture.md`](docs/architecture.md)
before changing orca. The test suite never calls a real model; it uses a
fake agent (`src/runners/fake.ts`).
