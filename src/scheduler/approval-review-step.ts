// The reviewer's first look at refused commands, each scheduler tick
// (settings approvals.reviewer; policy/command-review.ts). One command at a
// time. "safe": orca approves it (approveCommand: same checks as yours, then
// the agent resumes once all its commands are decided). Otherwise it waits
// for you, with the reviewer's reason, and you get the notification.

import { execFile } from 'node:child_process';
import { approveCommand } from '../actions/approvals.ts';
import { commandToString } from '../config/project-config.ts';
import { listApprovals, setApprovalReview } from '../db/approvals.ts';
import { recordEvent } from '../db/events.ts';
import { getTask } from '../db/tasks.ts';
import type { Approval } from '../domain/types.ts';
import { alwaysYours, type CommandReview, parseReview, reviewPrompt } from '../policy/command-review.ts';
import { sanitizedEnv } from '../runners/env.ts';
import { OpenCodeRunner } from '../runners/opencode.ts';
import { type OrcaContext, projectForTask } from './context.ts';
import type { RunTracker } from './tracker.ts';

/** Runs the reviewer model in `cwd` with no tools; null when it can't answer (injectable for tests). */
export type CommandReviewer = (prompt: string, cwd: string) => Promise<string | null>;

export const opencodeReviewer = (ctx: OrcaContext): CommandReviewer => (prompt, cwd) =>
  new Promise((resolve) => {
    const r = ctx.settings.approvals.reviewer;
    const model = r.variant && !r.model.includes('#') ? `${r.model}#${r.variant}` : r.model;
    // No tools at all: it judges the command text.
    const permission = { edit: 'deny', read: 'deny', glob: 'deny', grep: 'deny', list: 'deny', bash: 'deny', webfetch: 'deny', external_directory: 'deny' };
    const args = ['run', '--format', 'json', '--standalone', '-m', model, '--title', 'orca: command check', '--', prompt];
    execFile(ctx.settings.agents.opencode.binary, args, { cwd, env: { ...sanitizedEnv(), PWD: cwd, OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission }) }, timeout: 3 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
      resolve(err && !stdout ? null : new OpenCodeRunner().parseOutput(stdout, '').finalText),
    );
  });

export const parseStoredReview = (a: Approval): CommandReview | null => {
  try {
    return a.review ? (JSON.parse(a.review) as CommandReview) : null;
  } catch {
    return null;
  }
};

/** Reviews one pending command; approves it when "safe". Returns the review. */
export async function reviewApproval(ctx: OrcaContext, a: Approval, reviewer: CommandReviewer): Promise<CommandReview> {
  const task = getTask(ctx.db, a.taskId);
  const { cfg } = projectForTask(ctx, task);
  const by = ctx.settings.approvals.reviewer.model;
  const folder = task.workspacePath ?? cfg.repository;
  const fixed = alwaysYours(a.command, [folder, cfg.repository]);
  const review: CommandReview = fixed
    ? { verdict: 'ask', why: `always yours: ${fixed}`, by: 'orca rules' }
    : parseReview(await reviewer(reviewPrompt(a.command, { project: cfg.name, task: task.title, folder, testCommands: cfg.verification.commands.map(commandToString) }), folder), by);
  setApprovalReview(ctx.db, a.id, JSON.stringify(review));
  recordEvent(ctx.db, 'approval.reviewed', { taskId: a.taskId, payload: { approval: a.id, verdict: review.verdict, why: review.why, by: review.by } });
  if (review.verdict === 'safe') {
    try {
      await approveCommand(ctx, a.id);
      recordEvent(ctx.db, 'approval.auto_approved', { taskId: a.taskId, payload: { approval: a.id, command: a.command, by } });
      return review;
    } catch (err) {
      // Your own approval would have hit the same check (e.g. the test database): it's yours now.
      const why = `${by} said safe, but orca refused to run it: ${err instanceof Error ? err.message : String(err)}`;
      setApprovalReview(ctx.db, a.id, JSON.stringify({ verdict: 'ask', why, by }));
      ctx.notify(`orca T${a.taskId} needs approval`, `${a.command} (${why})`);
      return { verdict: 'ask', why, by };
    }
  }
  ctx.notify(`orca T${a.taskId} needs approval`, `${a.command} (${review.why})`);
  return review;
}

/** Each tick: the next pending command nobody reviewed yet, one at a time. */
export function maybeReviewApprovals(ctx: OrcaContext, tracker: RunTracker, reviewer: CommandReviewer = opencodeReviewer(ctx)): void {
  if (!ctx.settings.approvals.reviewer.enabled || tracker.reviewingApproval) return;
  const next = listApprovals(ctx.db, { pendingOnly: true }).find((a) => !a.review && getTask(ctx.db, a.taskId).status === 'NEEDS_APPROVAL');
  if (!next) return;
  tracker.reviewingApproval = true;
  reviewApproval(ctx, next, reviewer)
    .catch((err: unknown) => {
      setApprovalReview(ctx.db, next.id, JSON.stringify({ verdict: 'error', why: err instanceof Error ? err.message : String(err), by: 'orca' }));
      ctx.notify(`orca T${next.taskId} needs approval`, next.command);
    })
    .finally(() => {
      tracker.reviewingApproval = false;
    });
}
