// Runs the independent reviewer (docs/verification.md, step 3) in a
// temporary detached checkout of the agent's code: a different harness than
// the one that did the work (claude <-> opencode), read-only permissions, a
// time limit, and a log in logs/T<id>/review-*.jsonl. A reviewer that edits
// files anyway, times out or gives no readable answer is reported and
// ignored; it never blocks the task.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectConfig } from '../config/project-config.ts';
import { expandHome, taskLogDir } from '../config/paths.ts';
import { agentRules, readPlaybook } from '../config/playbook.ts';
import { listAgentPauses } from '../db/agents.ts';
import { recordEvent } from '../db/events.ts';
import { updateTask } from '../db/tasks.ts';
import type { AgentType, Task } from '../domain/types.ts';
import { reviewRules } from '../policy/command-policy.ts';
import { workspaceEnv } from '../runners/env.ts';
import { runLogged } from '../supervisor/process.ts';
import type { CriterionResult, ProofRun, TestRun } from '../verification/evidence.ts';
import type { IntegrityFinding } from '../verification/integrity.ts';
import { agentClaim, type ChangeCheck } from '../verification/report.ts';
import { reReviewNote } from '../verification/review-fixes.ts';
import { applyReview, parseReview, type Review, type ReviewContext, reviewPrompt } from '../verification/review.ts';
import { git, gitTry, statusPorcelain } from '../workspace/git.ts';
import { SNAPSHOT_ENV } from '../workspace/merge-check.ts';
import { projectEnv } from '../workspace/node-version.ts';
import { BRAIN_READ_TOOLS, brainToolNames } from '../workspace/brain-tools.ts';
import { ticketOfTask } from '../actions/triage.ts';
import { brainProjectOf } from '../actions/intake-model.ts';
import { worksOnBase } from '../actions/task-branches.ts';
import type { OrcaContext } from './context.ts';
import type { RunTracker } from './tracker.ts';

/** The other harness, if it can run now; the fake agent reviews itself (tests only). */
export function reviewerFor(ctx: OrcaContext, worker: AgentType): AgentType | { none: string } {
  if (worker === 'fake') return 'fake';
  const other: AgentType = worker === 'claude' ? 'opencode' : 'claude';
  if (!ctx.settings.agents.enabled.includes(other)) return { none: `no second agent to review: enable ${other} in settings (agents.enabled), so a different model checks ${worker}'s work` };
  if (listAgentPauses(ctx.db).has(other)) return { none: `${other} is paused (usage limit), so nothing reviewed ${worker}'s work` };
  const why = ctx.runnerFor(other).unavailableReason(ctx.settings);
  return why ? { none: `${other} can't run (${why})` } : other;
}

/** brain for the reviewer (settings coordinator.brain_mcp): read lookups only. Null without brain, or when its tool list can't be read. */
export async function reviewerBrain(ctx: OrcaContext, harness: AgentType): Promise<{ command: string; args: string[]; off: string[] } | null> {
  const b = ctx.settings.coordinator.brain_mcp;
  if (!b || harness === 'fake') return null;
  const server = { command: b.command, args: b.args.map(expandHome) };
  if (harness === 'claude') return { ...server, off: [] }; // Claude Code allow-lists the read tools itself
  const names = await (ctx.brainTools ?? brainToolNames)(server);
  return names ? { ...server, off: names.filter((n) => !BRAIN_READ_TOOLS.includes(n)) } : null;
}

/** The confidence of the task's last completed review (the round before this one). */
function lastConfidence(ctx: OrcaContext, taskId: number, type: string): number | undefined {
  const row = ctx.db.prepare('SELECT payload FROM events WHERE task_id = ? AND type = ? ORDER BY id DESC LIMIT 1').get(taskId, type) as { payload: string } | undefined;
  const c = row ? (JSON.parse(row.payload) as { confidence?: number | null }).confidence : null;
  return typeof c === 'number' ? c : undefined;
}

export interface Reviewed {
  review: Review;
  criteria: CriterionResult[];
  findings: IntegrityFinding[];
}

export async function reviewChange(
  ctx: OrcaContext,
  task: Task,
  cfg: ProjectConfig,
  change: ChangeCheck,
  criteria: readonly CriterionResult[],
  tests: TestRun,
  proof: readonly ProofRun[] | undefined,
  tracker: RunTracker,
): Promise<Reviewed | null> {
  if (cfg.evidence.review === 'off') return null;
  const findings = change.findings;
  const pick = reviewerFor(ctx, task.agentType);
  const notRun = (review: Review): Reviewed => ({ review, ...applyReview(criteria, findings, review, '') });
  if (typeof pick !== 'string') return notRun({ agent: '-', outcome: 'skipped', detail: pick.none, criteria: [], concerns: [] });

  const rules = { block: cfg.evidence.review_confidence.block_below, note: cfg.evidence.review_confidence.note_below };
  const res = await runReviewer(ctx, task, cfg, pick, tracker, {
    label: 'review',
    from: change.diff.from,
    to: change.diff.to,
    round: task.reviewFixes + 1,
    prompt: (diff, start, context) => reviewPrompt(task, criteria, findings, tests, proof, diff, start, agentRules(readPlaybook(ctx.paths, cfg.name)), task.reviewFixes > 0 ? reReviewNote(agentClaim(ctx, task)) : '', context),
    apply: (review, dir) => ({ review, ...applyReview(criteria, findings, review, dir, rules) }),
  });
  if (res === null) return null;
  if ('failed' in res) return notRun({ agent: pick, outcome: 'failed', detail: res.failed, criteria: [], concerns: [], log: res.log });
  return res;
}

export interface ReviewerRun<T> {
  /** 'review' (one task) or 'plan-review' (the whole plan): log names, events. */
  label: 'review' | 'plan-review';
  /** Trees: the code before, and the code to review. */
  from: string;
  to: string;
  /** 1 for the first review, 2 after a fix round. */
  round: number;
  prompt: (diff: string, startCommit: string, context: ReviewContext | null) => string;
  /** Applied while the checkout still exists (citations are checked against it). */
  apply: (review: Review, dir: string) => T;
}

/**
 * Runs the reviewer (the other harness, read-only) in a temporary detached
 * checkout of `to`; null when orca is stopping, `failed` with why otherwise.
 */
export async function runReviewer<T>(ctx: OrcaContext, task: Task, cfg: ProjectConfig, pick: AgentType, tracker: RunTracker, run: ReviewerRun<T>): Promise<T | { failed: string; log: string } | null> {
  const repo = cfg.repository;
  const dir = join(ctx.settings.workspace_root, cfg.name, `.orca-${run.label}-T${task.id}`);
  const log = join(taskLogDir(ctx.paths, task.id), `${run.label}-${Date.now()}.jsonl`);
  const remove = () => {
    if (existsSync(dir)) gitTry(repo, ['worktree', 'remove', '--force', dir]);
    rmSync(dir, { recursive: true, force: true });
    gitTry(repo, ['worktree', 'prune']);
  };
  const failed = (detail: string) => ({ failed: detail, log });
  try {
    updateTask(ctx.db, task.id, { currentActivity: run.label === 'plan-review' ? `review: ${pick} checks the whole plan` : `review: ${pick} checks the change` });
    const startCommit = git(repo, ['commit-tree', run.from, '-m', 'orca review: starting code'], SNAPSHOT_ENV);
    const afterCommit = git(repo, ['commit-tree', run.to, '-p', startCommit, '-m', "orca review: the agent's code"], SNAPSHOT_ENV);
    remove();
    git(repo, ['worktree', 'add', '--detach', '-q', dir, afterCommit]);
    const diff = git(dir, ['diff', '--no-color', startCommit, 'HEAD']);
    const runner = ctx.runnerFor(pick);
    // brain holds work history (trackers, pull requests, discussions): only work projects have context there.
    const brain = worksOnBase(ctx.settings, cfg) ? null : await reviewerBrain(ctx, pick);
    const context = brain ? { ticket: ticketOfTask(ctx, task.id), branch: task.pushBranch ?? task.branchName, project: brainProjectOf(ctx, cfg.name) } : null;
    const rctx = { task, project: cfg, settings: ctx.settings, workspace: dir, rules: reviewRules(), env: workspaceEnv(projectEnv(cfg)), attempt: 1, ...(brain ? { brain } : {}) };
    const spec = runner.buildReview(rctx, run.prompt(diff, startCommit.slice(0, 12), context));
    const res = await runLogged(spec, log, cfg.evidence.review_timeout_minutes * 60_000);
    if (tracker.shuttingDown) return null;
    if (res.timedOut) return failed(`the reviewer timed out after ${cfg.evidence.review_timeout_minutes} min`);
    if (statusPorcelain(dir) !== '') return failed('the reviewer changed files despite read-only rules; its review is ignored');
    const out = runner.parseOutput(existsSync(log) ? readFileSync(log, 'utf8') : '', '');
    if (out.rateLimited) return failed(`the reviewer hit a usage limit (${out.error ?? ''})`.trim());
    const parsed = parseReview(out.finalText);
    if (!parsed) return failed(out.error ? `the reviewer failed: ${out.error.slice(0, 200)}` : 'the reviewer gave no readable answer');
    const before = run.round > 1 ? lastConfidence(ctx, task.id, `${run.label}.completed`) : undefined;
    const review: Review = { agent: pick, outcome: 'done', ...parsed, ...(before !== undefined ? { confidenceBefore: before } : {}), log };
    recordEvent(ctx.db, `${run.label}.completed`, {
      taskId: task.id,
      payload: { agent: pick, met: parsed.criteria.filter((c) => c.verdict === 'met').length, notMet: parsed.criteria.filter((c) => c.verdict === 'not_met').length, concerns: parsed.concerns.length, confidence: parsed.confidence ?? null, round: run.round, brain: Boolean(brain) },
    });
    return run.apply(review, dir);
  } catch (err) {
    return failed(`review could not run: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  } finally {
    remove();
  }
}
