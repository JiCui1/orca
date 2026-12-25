// Independent verification: orca runs the project's configured commands in
// the task worktree. The agent's own claims are never trusted.

import { checkTestSetup } from './test-command-check.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { commandAffected, commandOf, commandToString, commandWhen, type ProjectConfig, readFromDir, type VerificationCommand, type VerifyCommand, verificationFingerprint } from '../config/project-config.ts';
import { affectedTests } from './affected-tests.ts';
import { inScope } from './criteria.ts';
import type { Db } from '../db/database.ts';
import { finishVerification, insertVerification } from '../db/verifications.ts';
import type { ProjectRow } from '../domain/types.ts';
import { tailText } from '../runners/prompt.ts';
import { workspaceEnv } from '../runners/env.ts';
import { projectEnv } from '../workspace/node-version.ts';
import { runLogged } from '../supervisor/process.ts';
import { detectWorktreeTestDatabase, usesDevDatabase } from './test-db.ts';

export type PreflightResult =
  | { ok: true }
  | { ok: false; reason: 'verify_unconfirmed' | 'verify_manual'; detail: string; tampered?: boolean; needsConfirmation?: true };

/** True if the agent changed test-environment files (phpunit.xml, .env.testing, ...) in its worktree. */
export function testFilesTampered(cfg: ProjectConfig, worktree: string): boolean {
  return verificationFingerprint(cfg, readFromDir(worktree)) !== verificationFingerprint(cfg);
}

/**
 * Decides whether orca may run the verification commands in this worktree.
 * - The agent must not have changed test-environment files (always checked).
 * - `humanApproved`: the human OK'd this exact tree with `orca verify`
 *   after seeing which database the tests use; nothing else is required.
 * - mode manual: never without that OK.
 * - mode auto: the human confirmed this exact setup with
 *   `orca project confirm-tests`, and tests don't resolve to the dev DB.
 */
export function preflight(project: ProjectRow, cfg: ProjectConfig, worktree: string, humanApproved = false): PreflightResult {
  if (testFilesTampered(cfg, worktree)) {
    return {
      ok: false,
      reason: 'verify_unconfirmed',
      tampered: true,
      detail: `the agent changed test environment files (${cfg.verification.watch_files.join(', ')}) in its worktree; review before running tests`,
    };
  }
  if (humanApproved) return { ok: true };
  if (cfg.verification.mode === 'manual') {
    return { ok: false, reason: 'verify_manual', detail: 'this project runs tests only with your OK (verification.mode: manual)' };
  }
  const current = verificationFingerprint(cfg);
  if (!project.verifyConfirmedFingerprint) {
    return { ok: false, reason: 'verify_unconfirmed', needsConfirmation: true, detail: `test setup not confirmed; run: orca project confirm-tests ${cfg.name}` };
  }
  if (project.verifyConfirmedFingerprint !== current) {
    return {
      ok: false,
      reason: 'verify_unconfirmed',
      needsConfirmation: true,
      detail: `verification config or test files changed; run: orca project confirm-tests ${cfg.name}`,
    };
  }
  if (project.verifyConfirmedBy === 'orca' && cfg.verification.commands.length) {
    // Orca confirmed this setup itself: what the commands run here (the task may have changed a Makefile or scripts) must still pass the same rules.
    const again = checkTestSetup(worktree, cfg.verification.commands.map(commandToString));
    if (!again.ok) return { ok: false, reason: 'verify_unconfirmed', detail: `in this worktree the tests would run something orca doesn't confirm by itself (${again.why}); check it, then orca verify T<id>` };
  }
  if (usesDevDatabase(detectWorktreeTestDatabase(cfg.repository, worktree, cfg.verification.env))) {
    return { ok: false, reason: 'verify_unconfirmed', detail: 'tests in the worktree resolve to the development database; refusing to run' };
  }
  return { ok: true };
}

export interface VerifyResult {
  passed: boolean;
  failures: { command: string; output: string }[];
  /** Commands that failed once and passed on the immediate re-run (reported, not hidden). */
  flaky: string[];
  /** Commands not run: the change touched none of their `when` paths, or no affected tests. */
  skipped: { command: string; reason: string }[];
}

/**
 * The commands to run for a change: those without `when`, and those whose
 * `when` matches a changed file. `changed` null (unknown): all of them.
 */
export function selectCommands(commands: readonly VerificationCommand[], changed: readonly string[] | null): { run: VerificationCommand[]; skipped: { command: string; reason: string }[] } {
  const run: VerificationCommand[] = [];
  const skipped: { command: string; reason: string }[] = [];
  for (const c of commands) {
    const when = commandWhen(c);
    if (!when || changed === null || changed.some((f) => inScope(f, when))) run.push(c);
    else skipped.push({ command: commandToString(c), reason: `the change touches none of ${when.slice(0, 4).join(', ')}${when.length > 4 ? ', ...' : ''}` });
  }
  return { run, skipped };
}

/** A command as orca runs it: with the affected test files appended, and how to show it. */
export interface PlannedCommand {
  command: VerifyCommand;
  /** The configured command, before orca appended tests. */
  base: VerifyCommand;
  display: string;
  /** affected: true and only some tests: those files (orca appends them to the command). */
  tests?: string[];
  /** affected: true: why these tests, or why the whole suite. */
  why?: string;
}

/** Only plain repo paths go on a command line orca builds (no shell characters). */
const SAFE_PATH = /^[\w./@+-]+$/;

export function withTests(command: VerifyCommand, tests: readonly string[]): VerifyCommand {
  return typeof command === 'string' ? `${command} ${tests.join(' ')}` : { cmd: command.cmd, args: [...command.args, ...tests] };
}

/**
 * selectCommands, then for `affected: true` commands the tests the change
 * affects (verification/affected-tests.ts) in `dir`: the whole suite, only
 * those files, or not at all (reported with the skipped commands).
 */
export function planCommands(cfg: ProjectConfig, dir: string, changed: readonly string[] | null): { run: PlannedCommand[]; skipped: { command: string; reason: string }[] } {
  const { run, skipped } = selectCommands(cfg.verification.commands, changed);
  const planned: PlannedCommand[] = [];
  for (const entry of run) {
    const command = commandOf(entry);
    const display = commandToString(command);
    if (!commandAffected(entry)) {
      planned.push({ command, base: command, display });
      continue;
    }
    const a = affectedTests(dir, changed, { fullSuiteOn: cfg.verification.affected?.full_suite_on, maxFiles: cfg.verification.affected?.max_files });
    if (a.kind === 'none') skipped.push({ command: display, reason: a.why });
    else if (a.kind === 'full' || !a.files.every((f) => SAFE_PATH.test(f))) planned.push({ command, base: command, display: `${display} (whole suite)`, why: a.kind === 'full' ? a.why : 'a test path orca won\'t put on a command line' });
    else planned.push({ command: withTests(command, a.files), base: command, display: `${display} (${a.files.length} affected test file${a.files.length === 1 ? '' : 's'})`, tests: a.files, why: a.why });
  }
  return { run: planned, skipped };
}

/**
 * Runs every verification command in order, stopping at the first failure.
 * A failing command (not a timeout) runs once more: passing then marks it
 * flaky, which the evidence report shows as a note.
 */
export async function runVerification(opts: {
  db: Db;
  taskId: number;
  runId: number | null;
  cfg: ProjectConfig;
  worktree: string;
  logDir: string;
  timeoutMs: number;
  /** Files the task changed, to pick commands by their `when` (null: run all). */
  changed?: readonly string[] | null;
}): Promise<VerifyResult> {
  const { db, cfg } = opts;
  const { run: commands, skipped } = planCommands(cfg, opts.worktree, opts.changed ?? null);
  const env = workspaceEnv(projectEnv(cfg));
  let index = 0;
  const flaky: string[] = [];
  for (const { command, display } of commands) {
    index++;
    const spec =
      typeof command === 'string'
        ? { cmd: command, args: [], cwd: opts.worktree, env, shell: true }
        : { cmd: command.cmd, args: command.args, cwd: opts.worktree, env };
    const runOnce = async (suffix: string) => {
      const logPath = join(opts.logDir, `verify-${Date.now()}-${index}${suffix}.log`);
      const v = insertVerification(db, { taskId: opts.taskId, runId: opts.runId, command: display, logPath });
      const res = await runLogged(spec, logPath, opts.timeoutMs);
      const status = res.timedOut ? 'timed_out' : res.exitCode === 0 ? 'passed' : 'failed';
      finishVerification(db, v.id, status, res.exitCode);
      return { status, logPath, timedOut: res.timedOut };
    };
    let r = await runOnce('');
    if (r.status === 'failed' && cfg.evidence.rerun_failed) {
      const first = r;
      r = await runOnce('-rerun');
      if (r.status === 'passed') flaky.push(display);
      else r = first; // report the first failure's output
    }
    if (r.status !== 'passed') {
      const output = tailText(readFileSync(r.logPath, 'utf8'));
      const note = r.timedOut ? `(timed out after ${Math.round(opts.timeoutMs / 60000)} min)\n` : '';
      return { passed: false, failures: [{ command: display, output: note + output }], flaky, skipped };
    }
  }
  return { passed: true, failures: [], flaky, skipped };
}
