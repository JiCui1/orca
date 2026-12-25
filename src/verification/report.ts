// Runs the evidence checks for a task and records the report
// (docs/verification.md): the fixed-rule integrity checks before tests,
// and the full report (criteria, checks, tests, verdict) when the task
// goes to review.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { taskLogDir } from '../config/paths.ts';
import { recordEvent } from '../db/events.ts';
import { latestRun } from '../db/runs.ts';
import { updateTask } from '../db/tasks.ts';
import { listVerifications } from '../db/verifications.ts';
import type { Task } from '../domain/types.ts';
import { type OrcaContext } from '../scheduler/context.ts';
import { git } from '../workspace/git.ts';
import { taskCriteria, taskScope } from './criteria.ts';
import { taskDiff, type TaskDiff } from './diff.ts';
import { type CriterionResult, type Evidence, judgeCriteria, type ProofRun, type ScreenshotRun, type SmokeRun, type TestRun, VERDICT_WORDS, verdictOf, writeEvidence } from './evidence.ts';
import { type IntegrityFinding, integrityChecks } from './integrity.ts';
import type { Review } from './review.ts';
import { buildCard } from './card.ts';
import { siteUrlFor } from '../actions/preview.ts';
import { continuedFrom } from '../scheduler/dependencies.ts';

/** The "before" tree: where the task's first run started, else its base commit's tree. */
export function startTreeOf(task: Task): string | null {
  if (task.startTree) return task.startTree;
  if (!task.workspacePath || !task.baseCommit) return null;
  return git(task.workspacePath, ['rev-parse', `${task.baseCommit}^{tree}`]);
}

export interface ChangeCheck {
  diff: TaskDiff;
  findings: IntegrityFinding[];
}

/** The integrity checks on the task's change so far, or null if there is nothing to compare. */
export function checkChange(task: Task): ChangeCheck | null {
  const start = startTreeOf(task);
  if (!task.workspacePath || !start || !existsSync(task.workspacePath)) return null;
  const diff = taskDiff(task.workspacePath, start);
  return { diff, findings: integrityChecks(diff, { scope: taskScope(task) }) };
}

/** Feedback for the agent when the checks stop the task (verdict not_done). */
export function integrityFeedback(findings: readonly IntegrityFinding[]): string {
  const lines = ["Orca checked your change (not the tests yet) and it is not done:"];
  for (const f of findings.filter((x) => x.severity === 'stop')) {
    lines.push(`- ${f.title}${f.files.length ? `: ${f.files.join(', ')}` : ''}`);
    for (const l of f.lines ?? []) lines.push(`    ${l}`);
  }
  lines.push('', 'Do the task for real. Never skip, focus, delete or weaken tests to make them pass; fix the code instead. If a test is genuinely wrong, say so in your final message and leave it unchanged.');
  return lines.join('\n');
}

/** The agent's final message (a claim, shown as such). */
export function agentClaim(ctx: OrcaContext, task: Task): string | null {
  const run = latestRun(ctx.db, task.id);
  if (!run || !existsSync(run.logPath) || statSync(run.logPath).size > 8 * 1024 * 1024) return null;
  try {
    const text = ctx.runnerFor(task.agentType).parseOutput(readFileSync(run.logPath, 'utf8'), '').finalText;
    return text ? text.slice(0, 4000) : null;
  } catch {
    return null;
  }
}

/** Verification commands recorded since `since` (ISO time), for the report. */
export function testRunSince(ctx: OrcaContext, taskId: number, since: string, outcome: TestRun['outcome']): TestRun {
  const commands = outcome === 'passed'
    ? listVerifications(ctx.db, taskId)
      .filter((v) => v.startedAt >= since)
      .map((v) => ({ command: v.command, status: v.status, exitCode: v.exitCode, log: v.logPath }))
    : [];
  return { outcome, commands };
}

/**
 * Builds and stores the evidence report for the task's current tree, and
 * records its verdict on the task. Returns null when there is nothing to
 * compare (no worktree).
 */
/** The review card, with how each earlier step of the feature (its work is in this diff) came out. */
function cardFor(ctx: OrcaContext, task: Task, ev: Evidence): NonNullable<Evidence['card']> {
  const card = buildCard(ev, siteUrlFor(ctx, task));
  for (const step of continuedFrom(ctx, task.id)) {
    const how = step.verificationSkipped || step.skipTests ? 'tests NOT run' : step.evidenceVerdict ? VERDICT_WORDS[step.evidenceVerdict] : 'no evidence';
    card.checked.push(`earlier step T${step.id} (${step.title}): ${how}`);
    if (how !== VERDICT_WORDS.verified) card.watch.push(`T${step.id} was ${how}: orca evidence T${step.id}`);
  }
  return card;
}

/**
 * Adds the whole-plan review to a plan's last task's report: its findings join the checks
 * (they can only lower the verdict), the card shows it, and the report is written again.
 */
export function addPlanReview(ctx: OrcaContext, task: Task, ev: Evidence, planReview: NonNullable<Evidence['planReview']>, findings: readonly IntegrityFinding[]): Evidence {
  const checks = [...ev.checks.filter((c) => !c.id.startsWith('plan-')), ...findings];
  const { verdict, reasons } = verdictOf(ev.criteria, checks, ev.tests);
  const out: Evidence = { ...ev, checks, verdict, reasons, planReview, generatedAt: new Date().toISOString() };
  out.card = cardFor(ctx, task, out);
  writeEvidence(taskLogDir(ctx.paths, task.id), out);
  updateTask(ctx.db, task.id, { evidenceVerdict: verdict });
  recordEvent(ctx.db, 'evidence.recorded', { taskId: task.id, payload: { verdict, tree: ev.tree, reasons: reasons.length, planReview: planReview.outcome } });
  return out;
}

export function recordEvidence(
  ctx: OrcaContext,
  task: Task,
  tree: string,
  tests: TestRun,
  check: ChangeCheck | null = checkChange(task),
  extra: { criteria?: CriterionResult[]; proof?: ProofRun[]; findings?: IntegrityFinding[]; review?: Review; smoke?: SmokeRun[]; screenshots?: ScreenshotRun[] } = {},
): Evidence | null {
  if (!check) return null;
  const criteria = extra.criteria ?? judgeCriteria(taskCriteria(task), check.diff, tests);
  const findings = extra.findings ?? check.findings;
  const { verdict, reasons } = verdictOf(criteria, findings, tests);
  const ev: Evidence = {
    version: 1,
    taskId: task.id,
    tree,
    startTree: check.diff.from,
    generatedAt: new Date().toISOString(),
    verdict,
    reasons,
    criteria,
    checks: findings,
    tests,
    ...(extra.proof ? { proof: extra.proof } : {}),
    ...(extra.review ? { review: extra.review } : {}),
    ...(extra.smoke ? { smoke: extra.smoke } : {}),
    ...(extra.screenshots ? { screenshots: extra.screenshots } : {}),
    diff: {
      files: check.diff.files.map((f) => ({ path: f.path, status: f.status, added: f.added.length, removed: f.removed.length })),
      insertions: check.diff.insertions,
      deletions: check.diff.deletions,
    },
    agentClaim: agentClaim(ctx, task),
  };
  ev.card = cardFor(ctx, task, ev);
  writeEvidence(taskLogDir(ctx.paths, task.id), ev);
  updateTask(ctx.db, task.id, { evidenceVerdict: verdict });
  recordEvent(ctx.db, 'evidence.recorded', { taskId: task.id, payload: { verdict, tree, reasons: reasons.length } });
  return ev;
}
