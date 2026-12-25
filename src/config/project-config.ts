// Per-project configuration, stored as YAML in ~/.orca/projects/<name>.yaml.
// It lives outside the repository on purpose: repository content is
// untrusted, so an agent must not be able to change how its work is verified.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import { z } from 'zod';
import { resolveBaseRef } from '../workspace/git.ts';
import type { OrcaPaths } from './paths.ts';
import { expandHome } from './paths.ts';

/** A verification command: a shell string, or an executable + args array. */
const CommandSchema = z.union([
  z.string().min(1),
  z.object({ cmd: z.string().min(1), args: z.array(z.string()).default([]) }),
]);
export type VerifyCommand = z.infer<typeof CommandSchema>;

/**
 * A verification command, optionally only for some changes: `when` lists
 * path globs; the command runs only if the task changed a matching file
 * (e.g. the PHP suite for backend files, `npm run build` for frontend ones).
 *   - php artisan test                                  (always)
 *   - { run: "npm run build", when: ["resources/js/**", "**\/*.vue"] }
 *   - { cmd: vendor/bin/pest, args: [--parallel], when: ["**\/*.php"] }
 * `affected: true`: the command takes test files as arguments (php artisan
 * test, pest, phpunit 10+, vitest, jest, pytest); orca passes only the tests
 * the change affects (verification/affected-tests.ts), or none of them.
 *   - { run: "php artisan test", affected: true }
 */
const VerificationCommandSchema = z.union([
  z.string().min(1),
  z.object({ cmd: z.string().min(1), args: z.array(z.string()).default([]), when: z.array(z.string().min(1)).min(1).optional(), affected: z.boolean().optional() }),
  z.object({ run: z.string().min(1), when: z.array(z.string().min(1)).min(1).optional(), affected: z.boolean().optional() }),
]);
export type VerificationCommand = z.infer<typeof VerificationCommandSchema>;

/** The command itself (a shell string or executable + args), without `when`. */
export function commandOf(c: VerificationCommand): VerifyCommand {
  if (typeof c === 'string') return c;
  return 'run' in c ? c.run : { cmd: c.cmd, args: c.args };
}

/** Whether orca passes only the affected test files to this command. */
export const commandAffected = (c: VerificationCommand): boolean => typeof c !== 'string' && c.affected === true;

/** The path globs a command is limited to, or null (always runs). */
export const commandWhen = (c: VerificationCommand): string[] | null => (typeof c === 'string' ? null : (c.when ?? null));

export const ProjectConfigSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i, 'letters, digits, . _ - only'),
  /** Other names for this project (case-insensitive), e.g. [nw] for northwind. */
  aliases: z.array(z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i, 'letters, digits, . _ - only')).default([]),
  /** One line about the project, shown to the coordinator (e.g. "Northwind demo store"). */
  description: z.string().optional(),
  repository: z.string().min(1),
  base_branch: z.string().default('main'),
  remote: z.string().default('origin'),
  default_agent: z.enum(['opencode', 'claude', 'fake']).default('claude'),
  max_concurrency: z.number().int().min(1).default(1),
  /** OpenCode model override for this project (provider/model). */
  model: z.string().optional(),
  /** OpenCode reasoning variant override for this project (e.g. high). */
  variant: z.string().optional(),
  /** Claude Code model override for this project (e.g. sonnet). */
  claude_model: z.string().optional(),
  /** Claude Code effort override for this project. */
  claude_effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  verification: z
    .object({
      /**
       * auto: orca runs the commands itself (requires `orca project confirm-tests` once).
       * manual: tests run only when the human says so per task (`orca verify T12`),
       * or the human sends the task to review without them (`orca skip-verify T12`).
       * Use manual when tests could touch a real database.
       */
      mode: z.enum(['auto', 'manual']).default('auto'),
      /** Verify one task of this project at a time (tests share a database). Set false for DB-free tests. */
      exclusive: z.boolean().default(true),
      commands: z.array(VerificationCommandSchema).default([]),
      /** Extra environment for verification and approved commands (e.g. test DB). */
      env: z.record(z.string(), z.string()).default({}),
      timeout_minutes: z.number().positive().optional(),
      /** Repo files whose content affects tests (re-confirm when they change). */
      watch_files: z.array(z.string()).default([]),
      /**
       * For commands with `affected: true` (verification/affected-tests.ts):
       * a change to any of these paths (on top of the built-in list: test
       * setup, dependencies, config, migrations, routes, providers,
       * middleware) runs the whole suite; so does a selection of more than
       * max_files tests.
       */
      // Optional (no default): a default would change every project's test fingerprint (confirm-tests again).
      affected: z.object({ full_suite_on: z.array(z.string()).optional(), max_files: z.number().int().min(1).optional() }).optional(),
    })
    .prefault({}),
  /** Evidence checks (docs/verification.md). Outside `verification` so changing it doesn't need confirm-tests again. */
  evidence: z
    .object({
      /**
       * How many test criteria per task orca proves by running the
       * verification commands on the starting code plus the agent's new
       * test (it must fail there and pass on the agent's code). Each costs
       * one extra test run, plus one baseline run per starting commit. 0: off.
       */
      before_after: z.number().int().min(0).max(10).default(3),
      /** Run a failing verification command once more; passing then is reported as flaky. */
      rerun_failed: z.boolean().default(true),
      /** An independent reviewer (the other harness, read-only) checks every change before review. off: no reviewer. */
      review: z.enum(['other_agent', 'off']).default('other_agent'),
      review_timeout_minutes: z.number().positive().default(15),
      /**
       * When the reviewer finds a criterion not met or a high concern, the
       * task goes back to its agent this many times before it reaches you:
       * the agent checks each finding, fixes the real ones, says why for the
       * rest, and the tests and the review run again. 0: findings only go to you.
       */
      review_fixes: z.number().int().min(0).max(3).default(1),
      /**
       * When a plan's last task is done, one more review of the whole plan's code against the
       * plan's goal (and the ticket): its findings go back to that task's agent this many times
       * (1: review, fix, review again). Plans of one task skip it.
       */
      plan_review_fixes: z.number().int().min(0).max(3).default(1),
      /**
       * The reviewer's confidence (0-100) that the change resolves the issue as asked: below
       * block_below the task needs your eyes, below note_below it's a note. It never raises a verdict.
       */
      review_confidence: z
        .object({ block_below: z.number().min(0).max(100).default(50), note_below: z.number().min(0).max(100).default(75) })
        .prefault({}),
      /**
       * Smoke checks you write (step 4): named commands that show behavior
       * tests can't, e.g. a request against a route, or a script that saves a
       * screenshot. A criterion with check "smoke" names one. They run in the
       * task's worktree after its tests pass, with ORCA_EVIDENCE_DIR set: files
       * written there are attached to the evidence report.
       */
      /**
       * Screenshot checks (verification/screenshot.ts, docs/verification.md):
       * a criterion with check "screenshot" names a page on the project's
       * local site, a few steps (click, fill, ...) and text that must (not)
       * show; orca opens it in headless Chrome and attaches the screenshot.
       * Off until you turn it on: the steps click through your local site,
       * which may write to its database. url: the site (default: the Herd
       * site serving this repository). build: a command you wrote that
       * rebuilds frontend assets first when the change touched frontend
       * files and no Vite dev server is running (e.g. npm run build).
       */
      screenshots: z
        .object({ enabled: z.boolean().default(false), url: z.string().url().optional(), build: CommandSchema.optional(), timeout_seconds: z.number().positive().default(60) })
        .prefault({}),
      smoke: z
        .array(z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i), description: z.string().default(''), command: CommandSchema, timeout_minutes: z.number().positive().default(5) }))
        .default([]),
    })
    .prefault({}),
  /** Finishing a task (docs/auto-finish.md): auto = commit + push + after by itself when plain "verified" (unset: settings projects.auto_finish for projects on their base branch); after = commands you wrote, run in the checkout once it's in. */
  finish: z
    .object({
      auto: z.boolean().optional(),
      /** orca may merge task branches into the base branch (orca merge, automatic finish). Unset: personal projects (on their base branch) yes, others no. */
      merge: z.boolean().optional(),
      after: z.array(CommandSchema).default([]),
    })
    .prefault({}),
  /** Autonomous intake for this project (docs/intake.md): off, draft (tasks wait for your OK), auto (starts clear tickets once the track record allows). */
  intake: z.enum(['off', 'draft', 'auto']).default('off'),
  preview: z
    .object({
      /** Herd site to re-link for `orca preview` (default: the one linked to this repository). */
      site: z.string().optional(),
      /** Show a task's work on the local site by itself when it reaches review (actions/auto-preview.ts). */
      auto: z.boolean().default(true),
    })
    .prefault({}),
  workspace: z
    .object({
      /** Work directly on base_branch in your checkout (no new branch unless a task names one). Unset: settings projects.direct_roots decides. */
      direct: z.boolean().optional(),
      /** Files copied from the main checkout into each new worktree (e.g. .env.testing). */
      copy_files: z.array(z.string()).default([]),
      /** Commands run once in a new worktree before the agent starts (e.g. composer install). */
      setup_commands: z.array(CommandSchema).default([]),
      /**
       * Work directly in the main checkout when it is free (on the base
       * branch, up to date, no uncommitted changes, no other task in it)
       * instead of creating a worktree. See workspace/main-checkout.ts.
       */
      use_main_checkout: z.boolean().default(true),
      /**
       * Node.js for this project's tasks (vite+): "lts" (default, the current
       * LTS), a version such as "18" or "20.11.0" for projects that need an
       * older one, or "project" to keep the project's own .nvmrc/engines.
       * See workspace/node-version.ts.
       */
      node_version: z.string().default('lts'),
    })
    .prefault({}),
  policy: z
    .object({
      /** Extra bash command patterns the agent may run without asking. */
      allow: z.array(z.string()).default([]),
      /** Extra bash command patterns that are always refused. */
      deny: z.array(z.string()).default([]),
    })
    .prefault({}),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export function projectConfigPath(paths: OrcaPaths, name: string): string {
  return join(paths.projectsDir, `${name}.yaml`);
}

export function loadProjectConfig(path: string): ProjectConfig {
  if (!existsSync(path)) throw new Error(`project config not found: ${path}`);
  const result = ProjectConfigSchema.safeParse(parse(readFileSync(path, 'utf8')));
  if (!result.success) {
    throw new Error(`invalid project config ${path}:\n${z.prettifyError(result.error)}`);
  }
  const cfg = result.data;
  cfg.repository = resolve(expandHome(cfg.repository));
  return cfg;
}

export function writeProjectConfig(path: string, cfg: ProjectConfig): void {
  const header = '# orca project config. Edit freely; changing verification requires `orca project confirm-tests` again.\n';
  writeFileSync(path, header + stringify(cfg), { mode: 0o600 });
}

/** Renders a command for display and logs. */
export function commandToString(c: VerifyCommand | VerificationCommand): string {
  if (typeof c === 'string') return c;
  return 'run' in c ? c.run : [c.cmd, ...c.args].join(' ');
}

/**
 * Fingerprint of everything that decides what verification touches: the
 * verification section plus the watched files in the main checkout. If it
 * changes, the human has to confirm the test setup again.
 *
 * `read` returns a watched file's content (or null if missing). The default
 * reads from the base branch, falling back to the main checkout for
 * untracked files like .env.testing. Verification computes it again on the
 * task's worktree (`readFromDir`), so an agent editing phpunit.xml is caught.
 */
export function verificationFingerprint(
  cfg: ProjectConfig,
  read: (rel: string) => Buffer | null = readFromBaseBranch(cfg),
): string {
  const h = createHash('sha256');
  h.update(JSON.stringify(cfg.verification));
  for (const f of [...cfg.verification.watch_files].sort()) {
    h.update(`\0${f}\0`);
    h.update(read(f) ?? 'missing');
  }
  return h.digest('hex').slice(0, 16);
}

export function readFromDir(dir: string): (rel: string) => Buffer | null {
  return (rel) => {
    const p = join(dir, rel);
    return existsSync(p) ? readFileSync(p) : null;
  };
}

export function readFromBaseBranch(cfg: ProjectConfig): (rel: string) => Buffer | null {
  const fallback = readFromDir(cfg.repository);
  const base = resolveBaseRef(cfg.repository, cfg.base_branch, cfg.remote)?.sha ?? cfg.base_branch;
  return (rel) => {
    const r = spawnSync('git', ['show', `${base}:${rel}`], { cwd: cfg.repository });
    return r.status === 0 ? r.stdout : fallback(rel);
  };
}
