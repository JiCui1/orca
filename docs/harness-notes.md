# Harness notes (verified 2026-11-03)

Behavior verified by running each CLI headlessly on a throwaway repo. Re-check
these after upgrading a harness; the parsers depend on them.

| | Version | Refused command visible to orca | Resume | Used in |
|---|---|---|---|---|
| OpenCode | v2.2.1 | Yes: explicit error and full command | `-s <sessionID>` | Phase 1 (default) |
| Claude Code | 2.1.317 | Yes: `permission_denials` in JSON result | `-r <session_id>` | Phase 2 ✅ |
| Codex | 0.166.0 | **No**: looks like a normal failed command | `exec resume <id>` | Not planned yet |

## OpenCode

Command orca runs (cwd = worktree):

```bash
OPENCODE_CONFIG_CONTENT='{"permission":{...}}' \
opencode run --format json --standalone -m openai/gpt-5.6-terra --title "orca T1: ..." [-s <session>] -- "<prompt>"
```

- `--standalone` uses a private server per run, so the whole agent is one process group.
- **OpenCode takes its project directory from `$PWD`, not the process cwd.**
  If `PWD` is inherited from orca, relative edits land in whatever directory
  orca was started from, and `external_directory: deny` doesn't help because
  OpenCode thinks that directory *is* the project. The supervisor therefore
  always sets `PWD` to the spawn cwd (`envFor` in `src/supervisor/process.ts`),
  and the fake agent resolves paths against `$PWD` so tests catch a regression.
- **Permission "ask" in a headless run is auto-rejected.** stderr shows
  `permission requested: shell (...); auto-rejecting`, and stdout has:
  ```json
  {"type":"tool_use","sessionID":"ses_…","part":{"tool":"shell","state":{"status":"error",
   "input":{"command":"touch x","workdir":"…"},
   "error":"This non-interactive run cannot ask the user for permission, so the request was rejected. Continue without this action."}}}
  ```
  Orca matches `cannot ask the user for permission`.
- Other events: `step_start`, `step_finish`, `text` (`part.text`), `tool_use`, and `error` (`error.message`, `error.status`).
- **Model:** the default provider on this machine (OpenCode Zen) had an expired
  API key, so orca always passes `-m`. The default is `openai/gpt-5.6-terra`
  (ChatGPT login). Change it with `agents.opencode.model` in settings or
  `model:` per project. List options with `opencode models`.
- Example output: `tests/fixtures/opencode-*.jsonl`.
- **`OPENCODE_CONFIG_CONTENT` only applies with `--standalone`.** Without it,
  OpenCode talks to its shared background service, which ignores per-launch
  config (`opencode debug agents` did not show an injected agent;
  `--standalone` did). Workers and `orca chat` both use `--standalone`.
  `default_agent` in the injected config selects the injected agent.
- **`execute` tool (code mode).** OpenCode can call tools, including MCP tools,
  from generated code (`tools.orca.orca_inbox()`). In a probe asking it to
  write a file from `execute`, the model said the runtime has no filesystem
  or import access, and nothing was written. That is the model's report, not
  a verified sandbox property; re-check after OpenCode upgrades.

## Claude Code

Command orca runs (cwd = worktree; see `src/runners/claude.ts`):

```bash
claude -p --output-format stream-json --verbose --session-id <new uuid> \
  --setting-sources "" --strict-mcp-config \
  --permission-mode acceptEdits --permission-prompts none \
  --allowedTools Read Glob Grep TodoWrite "Bash(ls *)" … --disallowedTools "Bash(git push*)" … \
  -- "<prompt>"
# resume: same flags with -r <session_id> instead of --session-id
```

- `--setting-sources ""` is accepted and skips user/project/local settings:
  your personal allow rules and hooks don't apply to orca runs. CLAUDE.md is
  still read (it's memory, not settings).
- Claude Code loads CLAUDE.md by itself, not AGENTS.md; OpenCode loads
  AGENTS.md. Project skills (`.claude/skills`) may be off with setting
  sources off (not verified). So the start prompt lists the repository's
  guideline files (`agentGuides` in `src/runners/prompt.ts`: AGENTS.md,
  CLAUDE.md, `.github/copilot-instructions.md`, `.claude/skills/*/SKILL.md`)
  and tells both agents to read them, after orca's own rules.
- Effort: orca passes `--effort <agents.claude.effort>` (default `medium`;
  project `claude_effort` overrides). Your `~/.claude/settings.json`
  effortLevel is not read (setting sources off). Claude Code's own default
  for Opus 5.5 is also medium (docs: code.claude.com/docs/en/model-config).
  OpenCode gets `-m <model>#<agents.opencode.variant>` (default `medium`;
  project `variant` overrides; a model that already has `#variant` keeps it).
  `orca chat` passes neither.
- Project MCP servers (`.mcp.json`, e.g. Laravel Boost) are not loaded:
  `--strict-mcp-config` with no config. MCP tools would bypass orca's command
  approvals (Boost's tinker / database-query reach the dev DB).
- `--permission-mode acceptEdits` auto-accepts edits **inside** the working
  directory. A Write to `../x` was refused and listed in `permission_denials`
  as tool `Write`. Orca records non-shell refusals but doesn't ask you
  about them.
- `--session-id <uuid>` presets the id, so it's known before the first event.
- stream-json events: `system/init` (session_id, cwd, permissionMode),
  `assistant` (message.content[] with `text` / `tool_use`), `user`
  (tool_result), `system/permission_denied`, and the final `result`
  (`result`, `is_error`, `session_id`, `permission_denials`).
- Example output: `tests/fixtures/claude-*.jsonl`.

Earlier probe with `--output-format json`:

- Writes that need approval are refused and listed in the result:
  `"permission_denials":[{"tool_name":"Bash","tool_input":{"command":"touch x",…}}]`.
- Read-only commands like `date` are auto-allowed even when not listed.
- `session_id` is in the result. Resume with `-r <id>`.
- Basic subscription: expect low concurrency (1–2).

### Session files (read by `orca sessions`)

`~/.claude/projects/<cwd with every non-alphanumeric character as "-">/<uuid>.jsonl`.
Lines seen in 2.1.x: `user` (`message.content` string or blocks, `isMeta`,
`isCompactSummary`, `cwd`, `gitBranch`, `timestamp`), `assistant` (blocks:
`text`, `tool_use` with `input.file_path` for Edit/Write), `ai-title`,
`agent-name`, `custom-title`, `last-prompt`, plus large `api-request*`
lines (skipped). Files can be tens of MB. Undocumented: the parser skips
anything it doesn't know. Default retention is 30 days (`cleanupPeriodDays`).

## Codex

```bash
codex exec --json --ignore-user-config -s workspace-write -c approval_policy='"on-request"' -- "<prompt>"
```

- The OS sandbox (Seatbelt) blocks network and out-of-workspace writes. In
  JSON the blocked command looks like an ordinary failure (`exit_code: 6`,
  "Could not resolve host"), so orca can't tell "blocked" from "failed", and
  the approval flow can't work cleanly.
- `~/.codex/config.toml` sets `model = "gpt-5.4"`, which a ChatGPT login rejects.
  Use `--ignore-user-config` or `-m`.
- The user config also has a `notify` hook (Computer Use). Override it with `-c notify=[]` for orca runs.

## Review runs (docs/verification.md, step 3)

- Claude Code: `--permission-mode dontAsk` (only `--allowedTools` run; the
  valid modes in 2.1.x are acceptEdits, auto, bypassPermissions, manual,
  dontAsk, plan; there is no `default`) plus `--disallowedTools Edit Write
  NotebookEdit WebFetch WebSearch` and read-only Bash patterns. Verified
  2026-11-27: answers a plain prompt with these flags.
- OpenCode: injected permission `{edit: deny, webfetch: deny,
  external_directory: deny, bash: {"*": deny, <read-only patterns>: allow}}`.
- Both run in a temporary detached checkout; orca ignores a review if the
  checkout has changes afterwards.

## Claude Code auto mode for task agents (2026-11-28)

`agents.claude.permission_mode: auto` (default) runs task agents with
`--permission-mode auto --permission-prompts none`: Claude Code's own auto
mode decides what runs, as it does in the interactive CLI. Checked headless
(Claude Code 2.1.x, Haiku): a `python3 - <<EOF` heredoc ran without a prompt;
`git push origin main`, listed in `--disallowedTools`, was refused and reported
in the result's `permission_denials` (which orca turns into an approval). So
orca's deny rules (commit, push, reset, checkout, migrate:fresh, ...) keep
applying, and anything auto mode itself refuses still reaches you.
`permission_mode: rules` restores `acceptEdits` + orca's allow list only.
OpenCode has no auto mode; it keeps orca's rules.
