// Global orca settings (~/.orca/settings.yaml). All fields are optional in
// the file; defaults below are deliberately conservative.

import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';
import type { OrcaPaths } from './paths.ts';
import { expandHome } from './paths.ts';

const SettingsSchema = z.object({
  scheduler: z
    .object({
      max_concurrent_agents: z.number().int().min(1).default(1),
      max_concurrent_per_project: z.number().int().min(1).default(1),
      max_repair_attempts: z.number().int().min(0).default(2),
      agent_timeout_minutes: z.number().positive().default(30),
      verification_timeout_minutes: z.number().positive().default(20),
      tick_seconds: z.number().positive().default(2),
      /** Agents started per tick at most, so load can catch up before the next start. */
      max_starts_per_tick: z.number().int().min(1).default(2),
      /** Hold new agent starts while the 1-minute load average per CPU core is above this. 0 disables. */
      max_load_per_cpu: z.number().min(0).default(2),
      /** Hold new agent starts while available memory is below this. 0 disables. */
      min_free_memory_mb: z.number().min(0).default(1024),
      /** How often orca fetches and looks at git for what you did outside orca (push, merge, commit, edits). 0 disables. */
      outside_check_minutes: z.number().min(0).default(5),
    })
    .prefault({}),
  workspace_root: z.string().default('~/agent-workspaces'),
  agents: z
    .object({
      /** Agents that may be scheduled. Remove one to pause it (e.g. out of usage). */
      enabled: z.array(z.enum(['opencode', 'claude', 'fake'])).default(['opencode', 'claude']),
      /** After a usage limit: resume the agent and retry its tasks by itself when the limit resets (false: you run orca agents resume). */
      auto_resume: z.boolean().default(true),
      /** When the harness doesn't say when the limit resets: try again after this many minutes (0: wait for you). */
      limit_retry_minutes: z.number().min(0).default(60),
      /** Max agent processes per harness at once, e.g. { claude: 1 } on a basic plan. */
      max_concurrent: z.partialRecord(z.enum(['opencode', 'claude', 'fake']), z.number().int().min(1)).default({}),
      opencode: z
        .object({
          binary: z.string().default('opencode'),
          /** provider/model passed to `opencode run -m`. */
          model: z.string().default('openai/gpt-5.6-terra'),
          /** Reasoning effort as an OpenCode model variant (`-m <model>#<variant>`), e.g. low, medium, high. "" = OpenCode's default. */
          variant: z.string().default('medium'),
          /** Model for the independent reviewer (evidence step) when OpenCode reviews; "" = the task model above. */
          review_model: z.string().default(''),
          /** Reasoning effort for the reviewer; "" = variant above. */
          review_variant: z.string().default(''),
        })
        .prefault({}),
      claude: z
        .object({
          binary: z.string().default('claude'),
          /** Passed to `claude --model` (agents and `orca chat`); a full id or an alias (sonnet, opus). */
          model: z.string().default('claude-opus-5-5'),
          /**
           * How task agents' commands are allowed: auto = Claude Code's auto mode (as in your CLI; what it
           * refuses becomes an approval), rules = only orca's allow list. orca's deny rules apply either way.
           */
          permission_mode: z.enum(['auto', 'rules']).default('auto'),
          /** `claude --effort` for task agents (not orca chat): low, medium, high, xhigh, max. */
          effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
        })
        .prefault({}),
    })
    .prefault({}),
  preview: z
    .object({
      /** Path to the herd CLI; found on PATH or in the Herd app when not set. */
      herd: z.string().optional(),
    })
    .prefault({}),
  cleanup: z
    .object({
      /** Remove a PUSHED task's worktree this many hours after the push (the work is on the remote). 0 = never. */
      remove_pushed_after_hours: z.number().min(0).default(24),
      /** Remove a CANCELED/FAILED task's worktree after this many days; its changes are saved as a patch first. 0 = never. */
      remove_abandoned_after_days: z.number().min(0).default(7),
      /** Delete a finished task's logs (and saved patch) after this many days. 0 = never. */
      keep_logs_days: z.number().min(0).default(30),
      /** Flag tasks waiting on you (review, blocked, approvals) in the inbox after this many idle days. 0 = never. */
      stale_after_days: z.number().min(0).default(7),
    })
    .prefault({}),
  coordinator: z
    .object({
      /** Agent `orca chat` starts by default (its terminal UI is that agent's). */
      agent: z.enum(['claude', 'opencode']).default('claude'),
      /**
       * Your brain MCP server (read-only work history: Jira, DoneDone, Basecamp, Bitbucket, Notion),
       * so orca chat can look things up while planning. Only its read tools are allowed. null: off.
       */
      brain_mcp: z.object({ command: z.string().min(1), args: z.array(z.string()).default([]) }).nullable().default(null),
    })
    .prefault({}),
  panel: z
    .object({
      /** macOS app the panel's G key opens the task's folder in, to see its changes (like \`open -a "GitHub Desktop" .\`). null: no G key. */
      diff_app: z.string().nullable().default('GitHub Desktop'),
    })
    .prefault({}),
  projects: z
    .object({
      /** Folders new projects may be created in (`orca project create`, or orca chat), e.g. ~/Code. Nothing else is written to. */
      roots: z.array(z.string()).default([]),
      /** Projects inside these folders (e.g. ~/Desktop/self) work directly on their base branch: no new branch unless a task names one. A project's workspace.direct overrides. */
      direct_roots: z.array(z.string()).default([]),
      /** Projects that work on their base branch finish plain "verified" tasks by themselves: commit, push, finish.after (docs/auto-finish.md). */
      auto_finish: z.boolean().default(false),
      /** ...also "verified, with notes" tasks; their notes go on your "check later" list (docs/auto-finish.md). */
      auto_finish_with_notes: z.boolean().default(false),
      /**
       * Orca confirms a project's test setup itself when fixed rules pass every line its test
       * commands actually run (Makefile targets and package scripts resolved; only known test,
       * lint, type-check and build tools), and the command reviewer agrees when it's enabled
       * (docs/verification.md, "Orca confirms test setup"). Anything else waits for confirm-tests.
       */
      auto_confirm_tests: z.boolean().default(false),
    })
    .prefault({}),
  /** Triage (docs/triage.md): new work assigned to you, read from your brain store (Jira, DoneDone, Basecamp). */
  triage: z
    .object({
      /** brain's SQLite store, read-only. */
      brain_db: z.string().default('~/.brain/brain.db'),
      /** Your names as the trackers show them (e.g. "Sam Lee"): items assigned to these are yours. */
      me: z.array(z.string()).default([]),
      /** brain project -> orca project, when the names differ (e.g. shop-site: acme). */
      projects: z.record(z.string(), z.string()).default({}),
      /** Look back this many days the first time (later: since the last triage). */
      days: z.number().int().positive().default(7),
    })
    .prefault({}),
  /** Pull request status (docs/outside-orca.md), read from your brain store (triage.brain_db), which syncs Bitbucket. */
  pull_requests: z
    .object({
      /** Stop following a task's pull request this many days after the first check. */
      watch_days: z.number().int().positive().default(30),
    })
    .prefault({}),
  /** Autonomous intake (docs/intake.md): new tracker work assigned to you, picked up on its own per project (project intake: off | draft | auto). */
  intake: z
    .object({
      /** How to sync brain before each pass, e.g. { command: uv, args: [--directory, ~/brain, run, brain, sync] }. null: use whatever brain has. */
      brain_sync: z.object({ command: z.string().min(1), args: z.array(z.string()).default([]) }).nullable().default(null),
      /** Minutes between passes (sync + intake). 0: only orca intake run. */
      every_minutes: z.number().min(0).default(60),
      /** Only pass during these local hours (e.g. match brain's sync schedule). Unset: any time. */
      hours: z
        .object({
          days: z.array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])).default(['mon', 'tue', 'wed', 'thu', 'fri']),
          from: z.string().regex(/^\d{1,2}:\d{2}$/).default('00:00'),
          to: z.string().regex(/^\d{1,2}:\d{2}$/).default('24:00'),
        })
        .nullable()
        .default(null),
      /** Model that reads a ticket and the repository (read-only) and drafts the task or the question. */
      model: z.string().default('claude-sonnet-5-5'),
      /** Tasks intake may start on its own per day, across projects. */
      max_auto_per_day: z.number().int().min(0).default(3),
      /** Starting on its own needs this track record in the project: decided "verified" tasks, and how often they held up. */
      min_verified: z.number().int().min(0).default(10),
      min_verified_rate: z.number().min(0).max(1).default(0.9),
    })
    .prefault({}),
  /** Drafts of the PR description and the ticket reply (orca draft; docs/drafts.md). */
  drafts: z
    .object({
      /** Small model for drafts, through your Claude login (no tools). "" = a plain template, no model call. */
      model: z.string().default('claude-haiku-5-5'),
    })
    .prefault({}),
  /** A model's first look at commands an agent was refused (docs/approvals.md): "safe" runs them, anything else waits for you. Off unless enabled. */
  approvals: z
    .object({
      reviewer: z
        .object({
          enabled: z.boolean().default(false),
          /** OpenCode provider/model and reasoning variant. */
          model: z.string().default('openai/gpt-6-sol'),
          variant: z.string().default('medium'),
        })
        .prefault({}),
    })
    .prefault({}),
  notifications: z
    .object({
      /** macOS notification center pop-ups when a task needs you. */
      macos: z.boolean().default(true),
    })
    .prefault({}),
});

export type Settings = z.infer<typeof SettingsSchema>;

export function loadSettings(paths: OrcaPaths): Settings {
  const raw: unknown = existsSync(paths.settings) ? parse(readFileSync(paths.settings, 'utf8')) : {};
  const result = SettingsSchema.safeParse(raw ?? {});
  if (!result.success) {
    throw new Error(`invalid ${paths.settings}: ${z.prettifyError(result.error)}`);
  }
  const s = result.data;
  s.workspace_root = expandHome(s.workspace_root);
  s.projects.roots = s.projects.roots.map(expandHome);
  s.projects.direct_roots = s.projects.direct_roots.map(expandHome);
  s.triage.brain_db = expandHome(s.triage.brain_db);
  return s;
}

export function defaultSettings(): Settings {
  return SettingsSchema.parse({});
}

export const SETTINGS_TEMPLATE = `# orca global settings. Every key is optional; these are the defaults.
scheduler:
  max_concurrent_agents: 1
  max_concurrent_per_project: 1
  max_repair_attempts: 2
  agent_timeout_minutes: 30
  verification_timeout_minutes: 20
  tick_seconds: 2
  max_starts_per_tick: 2
  # New agents wait while the machine is busy (0 disables a check).
  max_load_per_cpu: 2
  min_free_memory_mb: 1024
  # Fetch and look at git for what you did outside orca (push, merge, commit). 0 = off.
  outside_check_minutes: 5

# Where task worktrees are created: <workspace_root>/<project>/T<id>
workspace_root: ~/agent-workspaces

agents:
  # Remove an agent from this list to stop scheduling it (e.g. out of usage).
  enabled: [opencode, claude]
  # Per-agent limit on simultaneous runs (useful on basic subscriptions).
  # max_concurrent: { claude: 1, opencode: 2 }
  opencode:
    binary: opencode
    model: openai/gpt-5.6-terra
    variant: medium               # reasoning effort (model#variant); "" = OpenCode's default
    review_model: ""              # the independent reviewer's model when OpenCode reviews ("" = model above)
    review_variant: ""            # its reasoning effort ("" = variant above)
  claude:
    binary: claude
    model: claude-opus-5-5
    effort: medium                # claude --effort: low, medium, high, xhigh, max
    permission_mode: auto         # auto: Claude Code's auto mode (orca's deny rules still apply); rules: orca's allow list only

# \`orca preview T<id>\`: serve a project's local site (Laravel Herd) from a
# task's worktree. The herd CLI is found on PATH or in the Herd app.
# preview:
#   herd: ~/Library/Application Support/Herd/bin/herd

# Automatic cleanup by the scheduler (0 disables each). Work that was never
# pushed is saved as a patch in the task's logs before its worktree goes.
cleanup:
  remove_pushed_after_hours: 24
  remove_abandoned_after_days: 7
  keep_logs_days: 30
  stale_after_days: 7

# \`orca chat\` uses this agent's terminal UI unless you pass --agent.
coordinator:
  agent: claude
  # brain_mcp: { command: uv, args: [--directory, ~/path/to/brain, run, brain-mcp] }   # chat can search brain

# \`orca panel\`: G opens the selected task's folder in this app to see its
# changes (only offered when the app is installed). null turns it off.
panel:
  diff_app: GitHub Desktop

# Folders new projects may be created in: \`orca project create <name> --in <folder>\`,
# or ask orca chat ("set up a new project foo in Code, remote git@github.com:me/foo.git").
projects:
  roots: []                       # e.g. [~/Code, ~/Sites]

# Triage: new work assigned to you, from your brain store (orca triage).
triage:
  brain_db: ~/.brain/brain.db
  me: []                          # your names as Jira/DoneDone/Basecamp show them
  projects: {}                    # brain project -> orca project, e.g. { shop-site: acme }

# Pull requests (merged, approved, changes requested, comments), read from
# your brain store above, which syncs Bitbucket. No token in orca.
pull_requests:
  watch_days: 30

notifications:
  macos: true
`;
