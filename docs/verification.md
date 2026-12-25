# Verification and evidence

Goal: when orca says a task is finished, you can trust it, because every
claim comes with evidence that **orca produced itself**. The agent's own
summary is shown, labeled as a claim, and never counts as evidence. Agents
get no more freedom (auto-approved commands, auto test mode, ...) until this
system has a track record that justifies it.

## The evidence report

Every task that reaches review gets a report, `~/.orca/logs/T<id>/evidence.json`,
tied to the exact source tree that was checked (its git tree hash). If the
worktree changes afterwards, the report no longer applies (commit already
refuses files changed after verification). Shown by `orca evidence T<id>`,
in `orca status` and in the panel.

The verdict is computed by fixed rules, never by a model:

| Verdict | Meaning |
|---|---|
| `verified` | Every criterion orca can check is proven (tests: shown failing before, passing after), no flags, test commands ran and passed. Manual checks don't count against it: they're listed as **check later** |
| `verified_notes` | As above but with notes to read: a lockfile changed, a flaky test, a test criterion only `supported` |
| `needs_eyes` | Something can't be shown by a machine: the report lists exactly what to look at |
| `not_done` | Orca's checks show the work is not done: sent back to the agent like failing tests (within the repair limit) |

Rule: **orca never claims more than the evidence shows.** A criterion orca
cannot check is `unchecked` and makes the verdict at best `needs_eyes`, with
one exception: `manual` checks (what only you can judge, often "after
deploy") are listed on the report card as **Later** and, once the task is
finished, in your inbox and the panel as **check later** until you run
`orca checked T<id>` (or tell orca chat). They don't hold a task whose other
checks are proven. A task needs at least one check orca could do itself: only
manual checks, no criteria, or a project with no test commands (so nothing
ran) is at best `needs_eyes`. Test commands skipped because the change
reaches none of their tests (affected tests) still count as run.

## Criteria with a check type

Acceptance criteria are written (and approved by you) before work starts,
each with how it will be checked:

| Check | Evidence | Status it can reach |
|---|---|---|
| `test` (with a test path or name) | `proven`: the named test fails on the starting code (plus only the agent's test files) and passes on the agent's code. `supported`: it changed and the tests pass, but orca couldn't show it failing before (the starting code already fails, flaky, turned off): a note. A test that passes even without the change proves nothing: `unchecked` | `proven`, `supported`, `unchecked` |
| `smoke` (with a check name) | one of the project's smoke checks (commands you wrote in its config) passes; its output and files are attached | `supported` (counts as evidence) |
| `screenshot` (page, steps, expect, absent) | orca opens the page on the project's local site in headless Chrome, runs the steps, attaches the screenshot and checks the text (see Screenshots below). Projects opt in | `supported` (the text checks pass), `failed` (expected text missing, old text still there), `unchecked` (a step couldn't run, or nothing to check: look at it) |
| `review` | the independent reviewer (the other harness, read-only) answers "met" citing a file:line that exists | `supported` (counts as evidence) |
| `manual` | only you can check it | `unchecked` |

A task can also have a **scope**: path globs the change should stay inside.
Plain-text criteria from before are treated as `manual`.

## Checks for cheating and overreach (fixed rules)

Run on the diff between the tree the task started from and the agent's tree,
before tests run (cheap, and nothing to approve if the agent did nothing).

| Severity | Checks |
|---|---|
| `stop` (→ `not_done`, back to the agent) | empty diff; skip/focus markers added to tests (`.skip(`, `.only(`, `xit(`, `markTestSkipped`, `@pytest.mark.skip`, ...) |
| `block` (→ at best `needs_eyes`) | test files deleted; files outside the scope; something that looks like a secret added; test environment files changed (already enforced by preflight) |
| `warn` (→ `verified_notes`) | more assertions removed than added in tests; lint/type ignore comments added; lockfiles or dependency manifests, migrations, env/config, CI files, snapshots changed; TODO/FIXME/placeholder added; a very large diff |

## Build order

1. **Criteria with check types, the fixed-rule checks, the evidence report and
   verdict** (`orca evidence`, status, panel). Test agents that cheat on
   purpose (does nothing, skips a test, deletes a test, edits outside scope,
   leaks a secret) must be caught: `tests/integration/evidence.test.ts`.
2. **Baseline and before/after tests** (done: `src/scheduler/proof-step.ts`,
   `tests/integration/evidence-proof.test.ts`; per project `evidence.before_after`,
   default 3 criteria per task, 0 = off; `evidence.rerun_failed` for the flaky re-run). The suite runs on the starting
   commit once (cached), so old failures aren't blamed on the agent and new
   ones can't hide; a criterion's test must fail before and pass after;
   one re-run to detect flaky tests. Same safety rules as now (your OK in
   manual mode, confirmed setup in auto mode, never the dev database).

## Test database

Tests run on their own (verification.mode: auto, the default), so before an
agent starts and again before orca runs tests, `scheduler/test-db-step.ts`
makes sure a Laravel project's tests use a test database
(`verification/test-db-setup.ts`):

- The database tests resolve to (`.env` < `.env.testing` < `phpunit.xml` <
  `verification.env`) must have "test" in its name and not be the
  development database (in-memory SQLite is fine).
- If not, orca points tests at `<dev db>_test`:
  - through `.env.testing` (created from a copy of `.env` when missing): a
    replaced line is commented out, never deleted, and every line orca adds
    or changes has an `# orca:` comment. `.env` itself is never changed;
  - when `phpunit.xml` sets the database (a tracked file orca won't edit),
    through `DB_DATABASE` in the project's `verification.env`, which tests and
    agents get as an environment variable. `force="true"` there: orca refuses.
- The database is created if missing (`mysql` / `createdb`, with the
  credentials from the env files), then checked again.
- Then orca asks Laravel itself: it boots the app the way a test does
  (`php -r`, with the environment orca runs tests with plus phpunit.xml's
  `<env>` values) and reads the default connection's database. That covers
  what the files can't show: `config/database.php`, cached config, `DB_URL`,
  shell variables. If Laravel names a non-test database, or the check can't
  run, tests don't run (`testdb.unsafe` / `testdb.failed`); a clean answer is
  recorded as `testdb.confirmed`. The same happens before a test or database
  command you approve for an agent, and "unsafe" can't be overridden there.
- Orca's own fix keeps your test confirmation, is recorded as a
  `testdb.prepared` event and shown as a notification. If it can't make tests
  safe (no client, access denied), the task is blocked with the reason and no
  test runs.
3. **Independent reviewer agent** (done: `src/scheduler/review-step.ts`,
   `src/verification/review.ts`, `tests/integration/evidence-review.test.ts`;
   per project `evidence.review: other_agent | off`, `evidence.review_timeout_minutes`).
   Runs in a temporary checkout of the agent's code with read-only
   permissions; a reviewer that edits files, times out or answers nothing
   readable is reported and ignored. It confirms a `review` criterion only by
   citing a file that exists; "not met" on any criterion, or a high concern,
   makes the verdict `needs_eyes`; low concerns are notes. Without a second
   harness enabled, no review runs and the report says so: a different model than the one that did
   the work, read-only, gets spec + diff + evidence (not the agent's story),
   must answer met / not met / unclear per criterion with file:line. It can
   lower a verdict, never raise one.

   **Fix rounds** (`src/verification/review-fixes.ts`,
   `tests/integration/review-fixes.test.ts`; per project
   `evidence.review_fixes`, default 1, 0 = off). A criterion "not met" or a
   high concern sends the task back to its agent before you see it (low
   concerns alone don't; they go along when a round happens). The agent gets
   the findings as another model's claims: it checks each against the code,
   fixes the real ones within the task, leaves the rest, and answers every
   finding ("fixed: ..." / "not changed: <why>"). Then the tests and the
   review run again, and the reviewer gets that reply (as data) so a fixed
   finding goes away and a declined one stays only if it still holds. After
   the last round the task reaches review with whatever is still open. Steps
   of a feature get their rounds too. `orca retry` / `orca reject` start
   the count again.

   **Context and confidence** (`tests/unit/review-confidence.test.ts`,
   `tests/integration/review-confidence.test.ts`). With brain set up
   (`coordinator.brain_mcp`), on work projects the reviewer gathers the context itself
   instead of relying on the task text: the ticket with its comments,
   related items on the ticket key and branch, the discussion behind it,
   and earlier pull requests in the same area. It judges the change against
   the issue as asked, so criteria that missed part of the ask, or
   contradict a later decision in the comments, come back as concerns.
   It gets brain's read lookups only (search, get, related, recent,
   projects): Claude Code allow-lists them; OpenCode gets every other tool
   brain lists switched off by name (`src/workspace/brain-tools.ts`), and no
   brain at all if that list can't be read. Personal projects without a
   Personal projects (those that work directly on their base branch) skip
   it: brain only holds work history, they have no context outside your
   computer.
   Every review also gives a **confidence** (0-100) that the change
   correctly and completely resolves the issue, with a reason. After a fix
   round the second review scores afresh and the card shows both
   ("Confident 82/100 (was 45 before the fixes): ..."), with the sources it
   found; chat and notifications report it too. It can only hold a task
   back (`evidence.review_confidence`): below `block_below` (default 50) the
   task needs your eyes, below `note_below` (75) it's a note, and a low
   score in the first round sends the reviewer's reason back to the agent
   like any finding.

   **Whole-plan review** (`src/scheduler/plan-review-step.ts`,
   `src/verification/plan-review.ts`, `tests/integration/plan-review.test.ts`;
   per project `evidence.plan_review_fixes`, default 1). A plan of several
   tasks gets one more review when its last task is done: after that task's
   own tests and review, once every other task of the plan has settled (in
   review, finished, committed, pushed, carried on by a later step, failed or
   canceled), and before you're notified. The reviewer sees the plan's goal,
   every task with its checks and where its code is (this checkout, a commit,
   or another branch), and the whole diff from before the plan's first task,
   and looks for what one-task reviews miss: parts that don't fit together,
   something no task did, the same thing done twice or differently,
   leftovers, tests that cover parts but not the whole flow. On work projects
   it gathers the ticket's context first, as above. It answers with concerns
   and a confidence for the whole. Its findings join the last task's report
   (`whole P<n>: ...`; they can only lower it), and a high concern or
   confidence below `block_below` goes back to that task's agent (it has the
   feature in its folder; findings in another task's code are answered
   "other task: T<id>"). After the last round the card shows
   `Whole P<n> (8 tasks): 85/100 (was 40 before the fixes): ...`. Plans of
   one task skip it; `evidence.review: off` turns it off with the task review.
4. **Behavior checks** (done, as smoke checks: `src/scheduler/smoke-step.ts`,
   `tests/integration/evidence-smoke.test.ts`). Not through `orca preview`:
   that re-points *your* local site, so orca never does it on its own.
   Instead, per project `evidence.smoke: [{name, description, command,
   timeout_minutes}]`, written by you; a criterion with check `smoke` names
   one; it runs in the task's worktree after the tests pass with
   `ORCA_EVIDENCE_DIR` set, and files written there (screenshots, responses)
   are attached. Original plan: approved smoke commands and before/after screenshots
   through the local preview, attached to the report.
5. **Track record** (done: `src/actions/track-record.ts`, `orca trust`,
   MCP `orca_trust`, `tests/integration/track-record.test.ts`). Each decision
   on a task with a verdict is stored (accepted as is / after your edits /
   rejected / canceled). Suggestions need a record: "verified" precision is
   stated only after 10 decisions; a command pattern is suggested after 5
   approvals and no denials (never broad programs, tests or migrations); auto
   test mode after 5 manual runs and no skips. Orca never applies them.

   **Outcome tracking** (`src/actions/outcome-signals.ts`,
   `src/actions/calibration.ts`, `tests/integration/outcome-tracking.test.ts`).
   Each decision also records who made it (you, or orca finishing the task by
   itself) and the task and whole-plan reviewers' confidence at that moment.
   Every 6 hours the scheduler looks at what happened to work committed in the
   last 30 days (read-only git and pull request status):
   - **reverted**: a later commit on the base branch reverts it;
   - **fixed soon after**: within 7 days, a commit outside the same plan
     touches its files and says fix / bug / hotfix / broken / regression;
   - **changes requested** on its pull request;
   - **a check-later failed**: `orca checked T<id> --failed "<what>"`, or tell
     orca chat.

   A decision **held up** when the work was accepted unchanged and nothing
   above happened. A task orca finished by itself counts only after a week
   without a bad signal (pending until then): nobody looked at it, so time is
   the check. `orca trust` shows, per project, how often each verdict held up,
   the same by the reviewer's confidence (below 50 / 50-74 / 75-89 / 90+) and
   the whole-plan review's, and the latest misses with why. "Verified held up
   N/M" is what intake's auto mode and the trust suggestions use. This is
   what to look at before trusting a verdict or tuning
   `evidence.review_confidence`.

After that: noticing what you do outside orca, a per-project playbook,
triage from Jira/Basecamp/DoneDone, and a spec check before tasks start.

## Orca confirms test setup

Orca runs a project's tests only after the setup is confirmed. By default
that's you (`orca project confirm-tests <name>`). With
`projects.auto_confirm_tests: true` in settings, orca confirms it itself
when a task first needs the tests, if:

1. the project's verification mode is `auto` (a project with no test commands
   first gets orca's suggestions from its files, as when it's added: a
   Makefile `test` target, the package's test script, `go test`, `cargo
   test`);
2. **fixed rules** pass every line the commands actually run
   (`verification/test-command-check.ts`): Makefile targets (variables,
   prerequisites, `cd` into subfolders) and npm / pnpm / yarn / composer
   scripts (including `pnpm -r` across workspace packages) are followed down
   to the tools, and each one must be a known test, lint, type-check or build
   tool (`go test`, `vitest`, `jest`, `phpunit`, `pest`, `php artisan test`,
   `pytest`, `cargo test`, `tsc`, `eslint`…). Anything that deploys, reaches
   the network, deletes, touches credentials, leaves the repository, or that
   orca can't follow (pipes, redirects, command substitution, make functions,
   unknown scripts) is refused;
3. the command reviewer (`approvals.reviewer`), when enabled, reads the
   resolved lines and says "safe".

It records `project.tests_auto_confirmed` with exactly what it approved, and
`orca project show` says who confirmed. Laravel tests still go to a test
database first (Test database, above). Because a task can change a Makefile
or a script, **a confirmation by orca is re-checked in every task's
worktree** before its tests run: if the task made the tests run something
the rules don't pass, that task waits for you. Anything orca doesn't confirm
waits for you as before, with the reason. Tasks already waiting on
confirm-tests get one try when the scheduler starts with the setting on.

## Spec check before tasks start

Done: `src/verification/spec-check.ts`, `tests/integration/spec-check.test.ts`.
Fixed rules run when a task or plan is created (and by the read-only MCP
tool `orca_check_plan`, which `orca chat` runs on every draft plan before
showing it):

| Severity | Rule |
|---|---|
| block (refused) | a `smoke` criterion names a check the project doesn't have |
| warn | no criteria / plain text only / every criterion manual (at best "needs your eyes") |
| warn | more than 8 criteria (split it) |
| warn | a `test` check in a project without a test command; a test folder that doesn't exist |
| warn | a scope glob matching no files, or covering over half the repository |
| warn | files named in the title/description that aren't in the repository |
| warn | an unfinished task already changes files in this scope (depends_on, or they conflict) |

`orca task add` shows the warnings and asks (`--yes` skips); MCP results
return them as `specWarnings`; they are recorded as a `spec.warnings` event.
Canceling asks why (`orca stop --reason`, panel **x**: unclear, wrong
approach, not needed, too big, or your words); `orca trust` shows the
reasons and warns when many tasks are canceled as unclear or too big.
Not yet: the optional read-only agent pass on large plans, and the
playbook's "never delegate" rule (comes with the playbook).

## Frontend changes

A Laravel suite passing says nothing about a Vue component or a stylesheet.

- **Commands by path.** A verification command can carry `when:` path globs;
  it runs only if the task changed a matching file. Laravel projects get
  (new projects automatically; existing ones with
  `orca project split-tests --all`):

  ```yaml
  commands:
    - run: php artisan test
      when: ['**/*.php', 'routes/**', 'config/**', 'database/**', 'tests/**', 'composer.lock', 'phpunit.xml', ...]
    - run: npm run build          # when package.json's build runs vite / mix / webpack
      when: ['resources/js/**', 'resources/css/**', '**/*.vue', '**/*.ts', 'vite.config.*', 'package.json', ...]
  ```

  A frontend-only task skips the PHP suite (and its database) and gets the
  build; the evidence lists what wasn't run and why. Before/after proof uses
  the same selection.
- **Honest verdict.** When a change touches frontend files and no frontend
  command (build, JS tests) or smoke check ran, the report gets the note
  "nothing ran the UI change; the reviewer only read it" (`ui_not_run`):
  at best "verified, with notes".
- **Spec check.** A frontend task in a project with nothing to build or run
  it (no frontend command, no smoke check on the task) gets a warning when
  it is created.
- **Seeing the page.** A smoke check (`evidence.smoke`) can open the page and
  save screenshots to `ORCA_EVIDENCE_DIR`; a passed one counts as running the UI.

Code: `src/verification/verify.ts` (selectCommands), `src/verification/ui-coverage.ts`,
`src/actions/laravel-commands.ts`; tests: `tests/integration/frontend-tests.test.ts`.


## Affected tests

A big suite on every change is slow. Mark a test command `affected: true`
and orca passes it only the tests the change reaches (fixed rules over the
diff, `src/verification/affected-tests.ts`; no model, nothing the agent says):

```yaml
verification:
  commands:
    - { run: "php artisan test", affected: true }   # also pest, phpunit 10+, vitest, jest, pytest
  affected:                                         # optional
    full_suite_on: ["app/Support/**"]               # more paths that run everything
    max_files: 40                                   # more affected tests than this: everything
```

| The change touches | Runs |
|---|---|
| test setup, dependencies, config, migrations, routes, providers, middleware (and `full_suite_on`) | the whole suite |
| a test file | that test |
| a file other code or tests mention by name (class, component, module, trait) | the tests that mention it, and the tests that mention a file that mentions it (one more step) |
| backend code (PHP, Python, Ruby, Go, Java) no test mentions | the whole suite: tests may reach it through a route or the container |
| copy, translations, styling, views, frontend files no test mentions | nothing: the command is skipped, and the review card says why |
| a code file with a name too common to trace (`helpers.php`, `utils.ts`) | the whole suite |

Before/after proof uses the same selection: the baseline runs only the
affected tests that exist on the starting code, and each criterion's run
only that criterion's tests. The review card shows what ran, e.g.
`php artisan test (3 affected test files)`, or `not run: php artisan test
(no test mentions anything the change touched)`.

The trade: a test that reaches the change only through a URL (a feature test
calling `/checkout` for a controller it never names) is missed when another
test does name it. Changing `affected` is a test setup change: run `orca
project confirm-tests <project>` again.

## Screenshots

For UI and copy changes a screenshot says more than a test asserting
strings. A criterion with check `screenshot` names a page on the project's
local site, the steps to reach the state to show, and text that must (not)
be on it:

```json
{"text": "the terms modal says 8:30am to 5:00pm", "check": "screenshot",
 "page": "/quote",
 "steps": [{"fill": "#postal_zip_code", "value": "H2X 1Y4"}, {"click": "#continue"}, {"wait": "#termsModal"}],
 "expect": ["8:30am to 5:00pm"], "absent": ["4:30pm"]}
```

After the tests pass, orca (`scheduler/screenshot-step.ts`):

1. makes sure the local site shows the task's code: a task in your main
   checkout is there already; a worktree task is put there by automatic
   preview when that is safe (docs/preview.md), otherwise the check waits
   (`orca preview T<n>`, then `orca recheck T<n>`)
2. rebuilds frontend assets when the change touched frontend files and no
   Vite dev server is running (`public/hot`), with the build command you
   wrote; without one the evidence notes the assets may be stale
3. opens the page in your installed Google Chrome, headless
   (`verification/screenshot.ts`, playwright-core), runs the steps (only
   click, fill, select, check, wait, press, with selectors; no scripts),
   never leaving the site's origin, and saves a full-page PNG
4. checks the visible text (case and spacing ignored)

The screenshot is on the review card and the evidence report; panel **i**
opens it. Steps click through your local site, which can write to its
database, so it is off until you turn it on per project:

```yaml
evidence:
  screenshots:
    enabled: true
    url: https://acme.test        # optional: default is the Herd site serving the repository
    build: npm run build          # optional: rebuild assets before the screenshot
    timeout_seconds: 60
```

With screenshots on, intake and orca chat use them for wording, copy,
translation and styling tasks instead of string-asserting tests.
