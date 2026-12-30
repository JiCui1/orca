# AGENTS.md — working on orca

Orientation for coding agents (Claude Code, OpenCode, Codex) working on
**this** repository. Read this first, then `docs/architecture.md`.

## What orca is

A local CLI (`orca`) that runs coding agents (OpenCode, Claude Code) on
tasks. Each task gets its own git worktree, and every agent run is
a supervised background process. Orca then verifies the work by running the
project's own commands. A human approves blocked commands, reviews the
diff, writes the commit message and confirms the push. Orchestration is
plain deterministic code: there is no LLM loop inside orca.

## Commands

```bash
npm install
npm run check        # typecheck + lint + tests: run before you finish
npm test             # vitest only
node bin/orca.js --help
```

There is no build step: Node runs the `.ts` files directly (native type
stripping). So:
- import with explicit `.ts` extensions (`import { x } from './y.ts'`)
- use only erasable TypeScript: **no `enum`, no `namespace`, no
  constructor parameter properties** (`constructor(private x: T)`)
- use `import type` for type-only imports

## Map

| Path | Responsibility |
|---|---|
| `src/domain/` | Types and the task **state machine** (`task-states.ts`): the single source of truth for legal transitions |
| `src/db/` | SQLite via `node:sqlite`. One file per table. `migrations/*.sql` applied in order |
| `src/config/` | Paths (`~/.orca`), global `settings.yaml`, per-project YAML (zod-validated), `playbook` (the human's per-project playbook, docs/playbook.md) |
| `src/scheduler/` | The loop: `dependencies` (QUEUED → READY), `dispatch` (pick + claim + start), `admission` (CPU/memory hold), `monitor` (liveness/timeout/activity), `finalize` (agent ended → next state; pauses agent on usage limit), `verify-step` → `evidence-step` (`proof-step`: before/after test runs; `review-step`: independent read-only reviewer, the other harness), `conflicts` (cross-task merge checks), `janitor` (cleanup of finished tasks), `stack` (the next PR of a large feature: starts on the earlier PR's work, uncommitted, moved onto the base branch once that PR merges; docs/pull-request-parts.md), `intake-step` (brain sync + intake pass on a timer), `reconcile` (notices what the human did outside orca: commits, pushes, merges, edits; docs/outside-orca.md) → `pull-requests` (Bitbucket pull request status, read-only), `scheduler` (tick) |
| `src/runners/` | One adapter per harness (`opencode.ts`, `claude.ts`). Pure: build the command line, parse the output log. `fake.ts` for tests |
| `src/supervisor/` | Spawning detached agents, killing process groups safely, running commands with timeouts, sampling load/memory |
| `src/workspace/` | git CLI wrapper, worktree create/reuse/remove, `main-checkout` (claim/release the human's checkout safely), `node-version` (Node for task worktrees via vite+), `herd` (list/re-link local Herd sites), read-only `merge-check` (snapshot commits, `git merge-tree`), `brain-pull-requests` (Bitbucket pull requests from the brain store, read-only) |
| `src/verification/` | Preflight (manual/auto mode, test setup confirmed? dev DB? agent tampered?), running verification commands, Laravel test-DB detection. Evidence (docs/verification.md): `criteria` (typed acceptance criteria, scope), `diff` (start tree vs worktree), `integrity` (fixed-rule checks: skipped/deleted tests, scope, secrets, sensitive files), `test-db-setup` (tests must use a test database: points them there, creates it; `scheduler/test-db-step`), `ui-coverage` (a frontend change nothing built or ran is a note), `affected-tests` (which tests a change reaches, for commands with `affected: true`), `screenshot` (headless Chrome: a page on the local site, fixed steps, PNG + text checks; `scheduler/screenshot-step`), `evidence` (per-criterion status + verdict rules, report file), `report` (runs the checks, writes the report) |
| `src/policy/` | allow / ask / deny command tiers → harness permission config |
| `src/actions/` | Things the **human** triggers (plus `scheduler-control`: background scheduler start/stop): approve/deny commands, verify/skip-verify, pause/resume agents, retry, cancel, reject, done (finish without commit), commit, push, move-to-main, preview (re-link the local Herd site to a worktree), clean, project add/create/confirm, `track-record` (decisions vs evidence verdicts; suggestions only), `playbook` (draft from history, lesson proposals; the human accepts), `triage` (tracker items from the brain store, fixed sorting rules; never creates or posts), `laravel-commands` (PHP suite for backend paths, Vite build for frontend paths; `project split-tests`), `drafts` (PR description and ticket reply drafts; never posts), `intake` + `intake-model` (new tracker work: started / drafted / question / yours, per project mode and track record; never posts), `auto-preview` (a task in review is on the local site) |
| `src/cli/` | Commander wiring only. `commands/*.ts` parse args and call `actions/`; `views.ts` / `inbox.ts` / `search.ts` build display/JSON models; `human-only.ts` lists commands agents may not run |
| `src/notify/` | macOS notifications |
| `src/mcp/` | `orca mcp` server for chat agents: read tools + create task/plan, cancel task, move a task to the main checkout, reject work in review (with feedback), preview a task on the local site (and end it), check a draft plan against the spec rules and see each task's branch name (read-only), triage tracker items (read-only) and mark one kept/skipped, track record (read-only), draft a PR description or ticket reply (never posts), add or create a project (auto tests on a test database; create: inside `projects.roots`, one empty initial commit, no push), remove a project from orca (no unfinished tasks; never touches the repository) **only** |
| `src/sessions/` | Read-only: earlier Claude Code sessions (outside orca) and where their work is now |
| `src/panel/` | `orca panel`: live terminal side panel (Ink + React via createElement, no JSX). `model` (read model), `sections` (today/yesterday days and sections, collapsible headings), `actions` (human actions incl. commit with typed message / push after branch confirm), `views`/`app` (UI), `panes` (tmux or Rex?) → `tmux` / `rex` (side pane toggle, terminal pane; tmux: active-pane styling), `mouse` (wheel scroll, click to select), `selection` (drag to copy) |
| `src/coordinator/` | `orca chat`: builds the interactive Claude/OpenCode coordinator session (prompt, MCP, read-only permissions) |
| `tests/unit`, `tests/integration` | Vitest. Integration tests use real git + real processes + the fake agent |

## Rules for changes

1. **Max 500 lines per file** (ESLint `max-lines` enforces it). Split by responsibility before you get close.
2. **Every task status change goes through `transitionTask`** (`src/db/tasks.ts`). It checks the state machine, does a compare-and-set on the old status, and writes an event. Never `UPDATE tasks SET status` directly. To add a state or transition, edit `src/domain/task-states.ts` and its diagram comment.
3. **Schema changes = new migration file** (`src/db/migrations/00N_name.sql`). Never edit a shipped migration.
4. **No shell strings for things orca builds.** Use argument arrays (`git(cwd, [...])`, `spawn(cmd, args)`). `shell: true` is only for commands a human wrote or approved (verification commands, approved commands).
5. **Never** add code that makes orca commit, push, merge, run tests the human hasn't allowed, or bypass a harness's permission system without a human action. These boundaries are the product. (Deliberate exceptions: `project create` makes a single empty "Initial commit" in a folder it just created, so a new repository has a base, and never pushes. And automatic finish, which the human opts into in settings (`projects.auto_finish`) or per project (`finish.auto`): for projects that work directly on their base branch, a plain "verified" task (and "verified, with notes" with `projects.auto_finish_with_notes`, its notes listed for the human) is committed, its base branch pushed as a fast-forward only, and the project's human-written `finish.after` commands run; anything less waits for the human. Personal projects (and projects with `finish.merge: true`) may also have a task branch merged into the base branch with a merge commit and the base branch pushed (fast-forward only): by automatic finish when plain verified, or by the human's `orca merge`. Work projects' branches go through pull requests, never merged by orca. See docs/auto-finish.md. And orca confirming a project's test setup itself, opt-in (`projects.auto_confirm_tests`): only when fixed rules (`verification/test-command-check.ts`) pass every line the test commands resolve to (known test, lint, type-check and build tools only), the command reviewer agrees when enabled, and re-checked in each task's worktree; see docs/verification.md, "Orca confirms test setup". And the command reviewer, also opt-in (`approvals.reviewer.enabled`): a model's "safe" approves a refused command in your place, only after fixed rules (`policy/command-review.ts`) passed it, and it still goes through every check `approveCommand` makes; anything else waits for you. See docs/approvals.md.) The same goes for the MCP server: never add tools that approve, confirm tests, verify/skip-verify, commit, push, pause/resume agents or clean (`tests/integration/mcp.test.ts` checks the tool list). Retry is allowed there (`orca_retry_task`, when the human asks) except for tasks waiting on a test decision or with the agent's own commits: a retry runs the agent again under the same permissions and approves nothing. And finish (`orca_finish_task`): for personal projects only (`finishBlocker`), when the human says reviewed tasks are good, chat runs exactly what `orca finish` runs; work projects refuse. New human-decision CLI commands go in `HUMAN_ONLY` (`src/cli/human-only.ts`).
6. Task text, repo contents and agent output are **untrusted**. Don't let them choose commands, paths or policies. The evidence verdict comes from fixed rules over what orca itself observed; an agent's claims never raise it, and a model (e.g. a future reviewer) may only lower it.
7. Raw agent output goes to log files (`~/.orca/logs/T<id>/…`), not to the `events` table.
8. New behavior needs a test. Use the fake agent (`tests/helpers.ts` → `fakeTask`, `runUntil`) for anything in the scheduler. The core suite must never call a real model.
9. Spawn processes only through `src/supervisor/process.ts` (`spawnDetached`, `runLogged`). It sets `PWD` correctly; OpenCode writes files relative to `$PWD`.
10. Keep modules boring: plain functions, explicit inputs (`OrcaContext`), no global state except the small `RunTracker`.

## Adding a harness (e.g. Codex)

Implement `AgentRunner` (`src/runners/agent-runner.ts`) in
`src/runners/<name>.ts` and register it in `src/runners/registry.ts`. Read
`docs/harness-notes.md` for what we verified about each CLI. The runner must
report refused commands in `RunOutcome.denied` so the approval flow works.
Shell refusals must use a tool name `isShellTool()` recognizes. Add a
fixture-based parser test like `tests/unit/claude-runner.test.ts`, and add
the agent to `tests/smoke/agents.test.ts`.

## Where things are documented

- `README.md`: user guide (install, workflow, every command)
- `docs/architecture.md`: design, state machine, recovery, safety model
- `docs/harness-notes.md`: verified behavior of OpenCode / Claude Code / Codex CLIs
- `IMPLEMENTATION.md`: phase checklist and what is done/not done
