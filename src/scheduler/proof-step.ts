// Before/after test runs (docs/verification.md, step 2). For each `test`
// criterion, orca shows the agent's test FAILS on the starting code and
// PASSES on the agent's code: the test really checks the change. It works
// with any stack, using only the project's verification commands:
//   1. baseline: the commands on the starting code (cached per starting tree
//      and test setup). If they already fail there, nothing can be proven.
//   2. per criterion: the starting code plus only that criterion's test
//      files (and other changed test support files). A failure here = proven.
// Runs happen in a temporary detached checkout (same copied files, setup
// commands, env and test database as the task worktree), never in the
// task's worktree or your main checkout. Verification already holds the
// project's test slot, so this never overlaps another task's tests.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type ProjectConfig, verificationFingerprint } from '../config/project-config.ts';
import { taskLogDir } from '../config/paths.ts';
import { updateTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { workspaceEnv } from '../runners/env.ts';
import { runLogged } from '../supervisor/process.ts';
import type { CriterionResult, ProofRun } from '../verification/evidence.ts';
import { isTestFile } from '../verification/integrity.ts';
import { type PlannedCommand, planCommands, withTests } from '../verification/verify.ts';
import type { ChangeCheck } from '../verification/report.ts';
import { git, gitTry } from '../workspace/git.ts';
import { SNAPSHOT_ENV } from '../workspace/merge-check.ts';
import { projectEnv } from '../workspace/node-version.ts';
import { directoryCopies, prepareCheckout } from '../workspace/worktree.ts';
import type { OrcaContext } from './context.ts';
import { cloneDirectory, runSetupCommands } from './dispatch.ts';
import type { RunTracker } from './tracker.ts';

interface RunResult {
  outcome: ProofRun['outcome'];
  command?: string;
  log?: string;
}

class Stopped extends Error {}

export interface Proved {
  criteria: CriterionResult[];
  proof: ProofRun[];
}

function baselineCachePath(ctx: OrcaContext, cfg: ProjectConfig, startTree: string, commands: readonly PlannedCommand[]): string {
  // The commands picked for the change (their `when`, affected tests) are part of the key: another selection is another baseline.
  const picked = createHash('sha256').update(commands.map((c) => JSON.stringify(c.command)).join('\n')).digest('hex').slice(0, 8);
  return join(ctx.paths.home, 'baselines', cfg.name, `${startTree}-${verificationFingerprint(cfg)}-${picked}.json`);
}

/** Runs every verification command in `dir`, stopping at the first failure (one re-run first, like verification). */
async function runAll(cfg: ProjectConfig, commands: readonly PlannedCommand[], dir: string, logDir: string, label: string, timeoutMs: number, tracker: RunTracker): Promise<RunResult> {
  const env = workspaceEnv(projectEnv(cfg));
  let flaky: string | undefined;
  for (const [i, { command, display }] of commands.entries()) {
    const spec = typeof command === 'string' ? { cmd: command, args: [], cwd: dir, env, shell: true } : { cmd: command.cmd, args: command.args, cwd: dir, env };
    const once = async (suffix: string) => {
      const log = join(logDir, `proof-${label}-${i + 1}${suffix}.log`);
      const res = await runLogged(spec, log, timeoutMs);
      if (tracker.shuttingDown) throw new Stopped();
      return { ok: res.exitCode === 0 && !res.timedOut, timedOut: res.timedOut, log };
    };
    const first = await once('');
    if (first.ok) continue;
    if (first.timedOut) return { outcome: 'skipped', command: display, log: first.log };
    if (cfg.evidence.rerun_failed && (await once('-rerun')).ok) {
      flaky = display;
      continue;
    }
    return { outcome: 'failed', command: display, log: first.log };
  }
  return flaky ? { outcome: 'flaky', command: flaky } : { outcome: 'passed' };
}

/** A temporary detached checkout of `commit`, set up like a task worktree. */
async function makeCheckout(ctx: OrcaContext, task: Task, cfg: ProjectConfig, commit: string, tracker: RunTracker): Promise<string> {
  const dir = join(ctx.settings.workspace_root, cfg.name, `.orca-check-T${task.id}`);
  removeCheckout(cfg, dir);
  mkdirSync(dirname(dir), { recursive: true });
  git(cfg.repository, ['worktree', 'add', '--detach', '-q', dir, commit]);
  prepareCheckout(cfg, dir);
  for (const d of directoryCopies(cfg, dir)) {
    updateTask(ctx.db, task.id, { currentActivity: `before/after check: copying ${d.rel}` });
    await cloneDirectory(d.from, d.to, join(taskLogDir(ctx.paths, task.id), 'setup.log'), tracker);
  }
  await runSetupCommands(ctx, task, dir);
  return dir;
}

function removeCheckout(cfg: ProjectConfig, dir: string): void {
  if (existsSync(dir)) gitTry(cfg.repository, ['worktree', 'remove', '--force', dir]);
  rmSync(dir, { recursive: true, force: true });
  gitTry(cfg.repository, ['worktree', 'prune']);
}

const keep = (c: CriterionResult, note: string): CriterionResult => ({ ...c, evidence: `${c.evidence}; ${note}` });

/**
 * Upgrades `supported` test criteria to `proven` (or downgrades them) by
 * running the tests before and after. Returns null when there is nothing to
 * prove or it is turned off (evidence.before_after: 0).
 */
export async function proveTestCriteria(
  ctx: OrcaContext,
  task: Task,
  cfg: ProjectConfig,
  change: ChangeCheck,
  criteria: readonly CriterionResult[],
  timeoutMs: number,
  tracker: RunTracker,
): Promise<Proved | null> {
  const max = cfg.evidence.before_after;
  const candidates = criteria.map((c, i) => ({ c, i })).filter(({ c }) => c.check === 'test' && c.status === 'supported' && c.files?.length);
  if (!max || !candidates.length || !cfg.verification.commands.length) return null;

  const repo = cfg.repository;
  const logDir = taskLogDir(ctx.paths, task.id);
  // The same commands verification ran for this change (by their `when`, and only the affected tests).
  const planned = planCommands(cfg, task.workspacePath ?? repo, change.diff.files.map((f) => f.path)).run;
  const startCommit = git(repo, ['commit-tree', change.diff.from, '-m', 'orca before/after check: starting code'], SNAPSHOT_ENV);
  // On the starting code: only the affected tests that exist there (new ones don't yet).
  const commands = planned.flatMap((c) => {
    if (!c.tests) return [c];
    const there = c.tests.filter((t) => gitTry(repo, ['cat-file', '-e', `${startCommit}:${t}`]) !== null);
    return there.length ? [{ ...c, command: withTests(c.base, there), tests: there }] : [];
  });
  // One criterion's run: its own tests are what's being proven, so affected commands run only those.
  const forCriterion = (files: string[]) => planned.map((c) => (c.tests ? { ...c, command: withTests(c.base, files), tests: files } : c));
  const afterCommit = git(repo, ['commit-tree', change.diff.to, '-m', "orca before/after check: the agent's code"], SNAPSHOT_ENV);
  const out = [...criteria];
  const proof: ProofRun[] = [];
  let dir: string | null = null;
  try {
    // 1. Baseline (cached).
    const cachePath = baselineCachePath(ctx, cfg, change.diff.from, commands);
    let baseline: RunResult | null = existsSync(cachePath) ? (JSON.parse(readFileSync(cachePath, 'utf8')) as RunResult) : null;
    const cached = baseline !== null;
    if (!baseline) {
      updateTask(ctx.db, task.id, { currentActivity: 'before/after check: tests on the starting code' });
      dir = await makeCheckout(ctx, task, cfg, startCommit, tracker);
      baseline = await runAll(cfg, commands, dir, logDir, 'baseline', timeoutMs, tracker);
      if (baseline.outcome === 'passed' || baseline.outcome === 'failed') {
        mkdirSync(dirname(cachePath), { recursive: true });
        writeFileSync(cachePath, `${JSON.stringify(baseline)}\n`);
      }
    }
    proof.push({ label: 'baseline', ...baseline, detail: cached ? 'cached' : undefined });
    if (baseline.outcome !== 'passed') {
      const why = baseline.outcome === 'failed' ? `the tests already fail on the starting code (${baseline.command})` : `the tests on the starting code were ${baseline.outcome === 'flaky' ? 'flaky' : 'inconclusive (timed out)'}`;
      for (const { c, i } of candidates) out[i] = keep(c, `orca couldn't show it failing without the change: ${why}`);
      return { criteria: out, proof };
    }

    // 2. Each criterion's tests on the starting code.
    const testFiles = change.diff.files.filter((f) => f.status !== 'D' && isTestFile(f.path)).map((f) => f.path);
    const claimed = new Set(candidates.flatMap(({ c }) => c.files ?? []));
    const support = testFiles.filter((p) => !claimed.has(p));
    for (const [n, { c, i }] of candidates.entries()) {
      if (n >= max) {
        out[i] = keep(c, `not run before/after (evidence.before_after: ${max} per task)`);
        continue;
      }
      updateTask(ctx.db, task.id, { currentActivity: `before/after check: criterion ${i + 1} without the change` });
      dir ??= await makeCheckout(ctx, task, cfg, startCommit, tracker);
      git(dir, ['checkout', '-q', '-f', '--detach', startCommit]);
      git(dir, ['clean', '-fdq']); // untracked only: copied dependencies (ignored) stay
      const files = [...(c.files ?? []), ...support];
      git(dir, ['checkout', afterCommit, '--', ...files]);
      const r = await runAll(cfg, forCriterion(files.filter((f) => isTestFile(f))), dir, logDir, String(i + 1), timeoutMs, tracker);
      proof.push({ label: String(i + 1), ...r });
      if (r.outcome === 'failed') {
        out[i] = { ...c, status: 'proven', evidence: `${(c.files ?? []).join(', ')} fails without the change (${r.command}) and passes with it` };
      } else if (r.outcome === 'passed') {
        out[i] = { ...c, status: 'unchecked', evidence: `${(c.files ?? []).join(', ')} passes even without the code change, so it doesn't show this criterion works` };
      } else {
        out[i] = keep(c, `the run without the change was ${r.outcome === 'flaky' ? 'flaky' : 'inconclusive (timed out)'}`);
      }
    }
    return { criteria: out, proof };
  } catch (err) {
    if (err instanceof Stopped) return null;
    // A failed check is reported, never fatal: the criteria keep their step-1 status.
    const msg = err instanceof Error ? err.message.split('\n')[0] : String(err);
    for (const { c, i } of candidates) if (out[i] === c) out[i] = keep(c, `before/after check failed to run: ${msg}`);
    proof.push({ label: 'error', outcome: 'skipped', detail: msg });
    return { criteria: out, proof };
  } finally {
    if (dir) removeCheckout(cfg, dir);
  }
}
