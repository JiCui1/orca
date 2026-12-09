// Smoke checks (docs/verification.md, step 4): behavior evidence tests can't
// give. Each is a command the human wrote in the project config
// (evidence.smoke, outside the repository, so an agent can't change it),
// named by a criterion with check "smoke". They run in the task's worktree
// after its tests passed (same safety gate), with ORCA_EVIDENCE_DIR set:
// files written there (screenshots, responses) are attached to the report.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { commandToString, type ProjectConfig } from '../config/project-config.ts';
import { taskLogDir } from '../config/paths.ts';
import { updateTask } from '../db/tasks.ts';
import type { Task } from '../domain/types.ts';
import { tailText } from '../runners/prompt.ts';
import { workspaceEnv } from '../runners/env.ts';
import { runLogged } from '../supervisor/process.ts';
import type { CriterionResult, SmokeRun } from '../verification/evidence.ts';
import { projectEnv } from '../workspace/node-version.ts';
import type { OrcaContext } from './context.ts';
import type { RunTracker } from './tracker.ts';

export async function runSmokeChecks(
  ctx: OrcaContext,
  task: Task,
  cfg: ProjectConfig,
  worktree: string,
  criteria: readonly CriterionResult[],
  tracker: RunTracker,
): Promise<{ criteria: CriterionResult[]; smoke: SmokeRun[] } | null> {
  const wanted = [...new Set(criteria.filter((c) => c.check === 'smoke' && c.smoke).map((c) => c.smoke as string))];
  if (!wanted.length) return null;
  const runs = new Map<string, SmokeRun>();
  for (const name of wanted) {
    const check = cfg.evidence.smoke.find((s) => s.name === name);
    if (!check) {
      runs.set(name, { name, outcome: 'missing', files: [] });
      continue;
    }
    updateTask(ctx.db, task.id, { currentActivity: `smoke check: ${name}` });
    const dir = join(taskLogDir(ctx.paths, task.id), 'evidence-files', name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const log = join(taskLogDir(ctx.paths, task.id), `smoke-${name}-${Date.now()}.log`);
    const env = { ...workspaceEnv(projectEnv(cfg)), ORCA_EVIDENCE_DIR: dir };
    const c = check.command;
    const spec = typeof c === 'string' ? { cmd: c, args: [], cwd: worktree, env, shell: true } : { cmd: c.cmd, args: c.args, cwd: worktree, env };
    const res = await runLogged(spec, log, check.timeout_minutes * 60_000);
    if (tracker.shuttingDown) return null;
    const files = existsSync(dir) ? readdirSync(dir).map((f) => join(dir, f)) : [];
    const outcome = res.timedOut ? 'timed_out' : res.exitCode === 0 ? 'passed' : 'failed';
    runs.set(name, { name, outcome, log, files, tail: existsSync(log) ? tailText(readFileSync(log, 'utf8')).slice(-1500) : undefined });
  }
  const out = criteria.map((c): CriterionResult => {
    if (c.check !== 'smoke' || !c.smoke) return c;
    const r = runs.get(c.smoke)!;
    const cmd = cfg.evidence.smoke.find((s) => s.name === c.smoke);
    const attached = r.files.length ? `; attached: ${r.files.map((f) => f.split('/').pop()).join(', ')}` : '';
    if (r.outcome === 'missing') return { ...c, status: 'failed', evidence: `no smoke check named "${c.smoke}" in the project config (evidence.smoke)` };
    if (r.outcome === 'passed') return { ...c, status: 'supported', evidence: `smoke check ${c.smoke} passed (${cmd ? commandToString(cmd.command) : ''})${attached}` };
    return { ...c, status: 'failed', evidence: `smoke check ${c.smoke} ${r.outcome === 'timed_out' ? 'timed out' : 'failed'}; see ${r.log}${attached}` };
  });
  return { criteria: out, smoke: [...runs.values()] };
}
