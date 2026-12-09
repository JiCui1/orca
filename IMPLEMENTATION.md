# Implementation checklist

Status as of 2026-11-03 (Phase 3 done). ✅ done and tested · 🟡 partial · ⬜ not started.

## Decisions (and deviations from the original spec)

| Decision | Why |
|---|---|
| `node:sqlite` instead of better-sqlite3 | Built into Node 22.13+; no native compile on Node 25 (not LTS) |
| Node native type stripping, no build step | Simpler for humans and agents; `bin/orca.js` imports `src/cli/main.ts` |
| CLI name `orca` | Per user |
| OpenCode as the first harness, Codex not used | Only OpenCode and Claude report refused commands explicitly (see `docs/harness-notes.md`) |
| Approvals instead of a big allowlist | Refused commands become approval requests, and orca runs approved ones itself |
| Agents never commit or push; human commit + push commands | Per user |
| Project config in `~/.orca/projects/*.yaml`, not in the repo | Repo content is untrusted |
| Session resume, approvals, repair loop and crash recovery pulled into Phase 1 | Needed for the approval flow to work at all |
| Default concurrency 1 | Conservative; raise in settings.yaml |

## Phase 0: environment and setup ✅
- ✅ Inspected Node 25.9, npm 11, git 2.50, tmux 3.4, OpenCode 2.2.1, Claude Code 2.1.317, Codex 0.166
- ✅ Probed headless permission behavior of all three harnesses (`docs/harness-notes.md`)
- ✅ TypeScript strict, ESLint (with `max-lines: 500`), Vitest, SQLite migrations, CLI entry

## Phase 1: one complete task (MVP) ✅
- ✅ Project registration, YAML config (zod), Laravel test-DB detection
- ✅ Task creation and persistence; state machine with compare-and-set transitions and events
- ✅ Scheduler with configurable global and per-project concurrency, priority with aging
- ✅ Worktree create/reuse/cleanup (main checkout use came later, see below)
- ✅ OpenCode runner (policy via `OPENCODE_CONFIG_CONTENT`, JSON parsing, session resume)
- ✅ Detached process supervision, logs, timeouts, process-group cancel, PID-reuse guard
- ✅ Independent verification with preflight (confirmed setup, untampered test files, not the dev DB)
- ✅ Command approvals (approve/deny/`--always`) → resume the same session
- ✅ Repair loop with limit; human reject with feedback
- ✅ Human commit (refused if changed after verification) and push (confirm branch, never force)
- ✅ Status/watch/show/logs/events/diff/open, `--json`, tmux line, macOS notifications
- ✅ Crash recovery: re-adopt live agents, escalate ambiguous runs, re-run interrupted verification
- ✅ Real OpenCode end-to-end run (see "Demonstrated" below)

## Phase 2: reliable execution ✅
Done in Phase 1: retry states, repair feedback, session IDs, crash reconciliation, cancel/timeout, atomic claiming, structured failure reasons.
- ✅ Claude Code runner: stream-json, preset session id, resume, your settings/hooks/MCP isolated, edits limited to the worktree
- ✅ Agent switching on rate limit (`orca retry --agent`), handled by the human
- ✅ Task dependencies (`--depends-on`): QUEUED until committed, stacked/merged worktrees, `dependency_failed` propagation
- ✅ Non-shell tool refusals recorded, not escalated (orca can only run shell commands)
- ✅ Rate-limit patterns for Claude/OpenAI usage-limit messages (from known message formats; a real limit hasn't been hit yet)
- ✅ MCP server (`orca mcp`): status, task detail/log, approvals (read-only), projects, create/cancel task; refuses to run inside orca workers
- ✅ Real smoke test passes for **both** OpenCode and Claude Code (`npm run smoke`); MCP verified over real stdio

## Phase 3: concurrency ✅
- ✅ Test modes per project: `verification.mode: auto | manual`. Manual = `orca verify` (one run, bound to the exact tree; typed DB name if it resolves to the dev DB) or `orca skip-verify` (review marked unverified, commit guard kept). `project add` picks manual for Laravel apps without a test DB
- ✅ Test/DB commands in approvals need `--tests-ok` when orca can't vouch for the test DB (never when the agent tampered with test files)
- ✅ Dev-DB detection reads gitignored `.env` from the main checkout when the worktree has none (it previously missed this)
- ✅ Parallel verification for DB-free tests (`verification.exclusive: false`)
- ✅ Usage limit → agent paused (`agent_pauses`), other tasks wait; `orca agents [pause|resume --retry]`
- ✅ Per-agent caps (`agents.max_concurrent`), start pacing (`max_starts_per_tick`)
- ✅ CPU/memory admission (`max_load_per_cpu`, `min_free_memory_mb`; macOS via `vm_stat`), shown in status/tmux/MCP
- ✅ Conflict detection (`orca conflicts`, `orca_conflicts`, notified at REVIEW_READY): task vs task and vs base branch via `git merge-tree`, read-only
- ✅ Faster working-tree hash (starts from a copy of the real index)
- Not doing (by decision): per-task databases (the user sets up test DBs per project); Bitbucket PR creation (done by hand)

## Coordinator (`orca chat`) ✅
- ✅ Plans: `orca_create_plan` (atomic, dependencies by key or task id, same project), `plans` table, `orca plan list|show|cancel`
- ✅ `orca inbox` / `orca_inbox`: every pending human decision with the exact command
- ✅ `orca chat`: interactive Claude Code (default) or OpenCode coordinator with orca MCP, read-only repo access, planner prompt; global configs untouched
- ✅ Human-only CLI commands refuse inside workers (`ORCA=1`) and the coordinator (`ORCA_COORDINATOR=1`)
- ✅ Project aliases + descriptions (`orca project alias`), name/alias lookup everywhere, case-insensitive
- ✅ `orca project scan <dir>`: registers every repo in a folder with stack-based verify suggestions; base = develop > origin/HEAD > main/master
- ✅ Task search (`orca task find`, `orca_find_tasks`), including finished tasks
- ✅ Tasks start from the newer of local and remote-tracking base branch
- ✅ `copy_files` directories (vendor, node_modules) cloned copy-on-write from the main checkout; defaults filled by add/scan and applied to all registered projects
- ✅ `coordinator.agent` setting picks `orca chat`'s UI (Claude Code or OpenCode)
- ✅ Real probe with both agents (headless, same config): read the inbox over MCP, read repo files, declined `orca commit`, could not write files

## Cleanup ✅
- ✅ Janitor in `orca run`: pushed worktrees after 24h, canceled/failed after 7d (changes saved as `final.patch` first), logs after 30d, interrupted copies; finished tasks only
- ✅ `orca task delete` (cancel + patch + remove worktree/branch, history kept; unpushed commit needs --force)
- ✅ `orca disk` (worktrees, auto-removal time, orphans, sizes), `orca clean --orphans`
- ✅ Stale flag in `orca inbox` for tasks idle on the human
- ✅ Last janitor pass when the scheduler stops; an interrupted dependency copy is removed instead of retried with the slow fallback
- ✅ `orca stop T<id> --delete` (human-only)

## Background scheduler ✅
- ✅ `orca scheduler start|stop|status`: `orca run` detached, log in `logs/scheduler.log` (rotated at 5 MB); stop = SIGTERM like Ctrl-C, waits for shutdown, `--force` kills; refuses to signal a pid that isn't orca
- ✅ `orca chat` starts the scheduler if it's off (`--no-scheduler` to skip); it outlives the chat

## Main checkout, earlier sessions ✅
- ✅ Tasks use the main checkout when free (clean, base branch, up to date, no other holder, no deps/start branch); released at push, after 24h when canceled/failed, or by `clean`/`delete`; leftovers stashed; removal of a main worktree refused everywhere; `use_main_checkout` per project
- ✅ Verified on BLOG: worktree + cloned vendor/node_modules boots Laravel from the worktree's own code, builds with Vite, serves pages; `public/build` added to copy defaults (Vite manifest)
- ✅ `orca sessions` / `orca_find_sessions` / `orca_session`: earlier Claude Code sessions per project, with where their work is now
- ✅ `start_from` / `--start-from`: continue a branch; push fast-forwards that branch only
- ✅ Per-task `base` (hotfix from master, sprint work from release/x) and `branch` (push name the human chose, new only, never a base); suggestions and the coordinator follow the repo's prefixes
- ✅ Coordinator create/cancel tools pre-allowed (auto mode blocked `orca_create_plan` silently)

## Panel and test defaults ✅
- ✅ New projects default to `verification.mode: manual`; existing unconfirmed auto projects switched (YAML backups in `~/.orca/backup-projects-20261105`)
- ✅ Per-task `--no-tests` / `skip_tests`: review unverified without running anything
- ✅ Default allow: `git grep`, `git fetch`, `php -l`
- ✅ `orca panel` (Ink): grouped live list, details, approve/deny/verify/skip/retry/cancel with confirmation, diff in pager, bell on new items; `orca panel toggle` tmux pane; `orca chat` opens it in tmux
- ✅ Panel: commit (typed message) and push (confirmed branch + y/N) from the panel, `t` terminal pane in the worktree, active pane labelled/highlighted in tmux, wrapped messages with `[y/N]` first
- ✅ Approve similar (`A` / `--similar`): allow same program + subcommand for the project and run waiting ones it covers; more read-only git/inspection commands allowed by default; agents told to prefer them
- Web dashboard: deferred (the panel covers it for now)
- ✅ Real coordinator probe: found the ACME loader session, saw it was merged, checked the code and asked before planning

## Next ⬜
After real use: `orca wait` so the coordinator chat reports task changes by itself; web dashboard only if the panel is not enough.

Dropped by decision: automated review agent (reviews tend to nitpick; the
coordinator challenges assumptions before planning instead) and CI status
(handled by the human after push).

## Demonstrated end to end (real OpenCode, 2026-11-03)

On a disposable repo with `slugify()` stubbed and `node test.js` as verification:

1. `orca task add` → `orca run` picked it up and created worktree `T1` on `orca/T1`.
2. OpenCode implemented the function, then tried `node test.js`, which is not on the allow list → `NEEDS_APPROVAL`.
3. `orca approve-cmd A1` → orca ran it in the worktree (all tests passed) → task `READY` → OpenCode **resumed the same session** (`ses_e5dcca…` in both runs).
4. Orca's own verification passed → `REVIEW_READY`. The agent suggested `feature/implement-slugify`.
5. `orca commit T1 -m …` → `orca push T1 --branch feature/implement-slugify` → the commit landed on the bare remote.
6. The main checkout stayed clean on its original commit. SIGTERM stopped the scheduler cleanly and released its lock.

The optional smoke test (`npm run smoke`) also passes against real OpenCode.

Bugs found by the real runs, fixed, and covered by tests:
1. **Push failed for relative remote URLs** when run from the worktree. Push
   now runs from the main repo with the exact committed sha, and the test
   repo uses a relative remote.
2. **Safety: OpenCode wrote outside the worktree.** OpenCode resolves its
   project directory from `$PWD`, which was inherited from orca, so a
   relative edit landed in orca's own directory. Every spawned process now
   gets `PWD` set to its cwd. The fake agent mimics OpenCode, so 11
   integration tests fail if this regresses.
