// Decides what happens after an agent process ends. The process exit code is
// never trusted on its own: the outcome comes from the agent's structured
// output plus git state, and success only means "ready for verification".

import { existsSync, readFileSync } from 'node:fs';
import { pauseAgent } from '../db/agents.ts';
import { insertApproval } from '../db/approvals.ts';
import { transaction } from '../db/database.ts';
import { recordEvent } from '../db/events.ts';
import { finishRun } from '../db/runs.ts';
import { blockTask, getTask, transitionTask, updateTask } from '../db/tasks.ts';
import type { Run } from '../domain/types.ts';
import { isShellTool, type RunOutcome } from '../runners/agent-runner.ts';
import { gitTry, statusPorcelain } from '../workspace/git.ts';
import type { OrcaContext } from './context.ts';

export function readLog(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/** Called once the agent process is gone. exitCode is undefined if unknown (e.g. after an orca restart). */
export function finalizeRun(ctx: OrcaContext, run: Run, exitCode: number | null | undefined): void {
  const runner = ctx.runnerFor(run.agentType);
  const outcome = runner.parseOutput(readLog(run.logPath), readLog(run.stderrPath));
  const task = getTask(ctx.db, run.taskId);

  // Ambiguous: orca did not see the exit and the agent left no final message
  // (e.g. orca and the agent both died). Escalate instead of guessing.
  if (exitCode === undefined && !outcome.finalText && !outcome.error && outcome.denied.length === 0) {
    if (!finishRun(ctx.db, run.id, 'interrupted', { errorSummary: 'outcome unknown', sessionId: outcome.sessionId })) return;
    if (outcome.sessionId) updateTask(ctx.db, task.id, { sessionId: outcome.sessionId });
    if (task.status === 'RUNNING') {
      blockTask(ctx.db, task.id, 'interrupted', 'the agent stopped without a final message; inspect logs, then orca retry');
      ctx.notify(`orca T${task.id} interrupted`, 'the agent run ended unexpectedly');
    }
    return;
  }

  const failed = Boolean(outcome.error) || exitedBadly(outcome, exitCode);
  const ok = finishRun(ctx.db, run.id, failed ? 'failed' : 'completed', {
    exitCode: exitCode ?? null,
    errorSummary: outcome.error,
    sessionId: outcome.sessionId,
  });
  if (!ok) return; // already finalized (e.g. canceled by the human)

  recordEvent(ctx.db, 'agent.completed', {
    taskId: task.id,
    runId: run.id,
    payload: { exitCode: exitCode ?? null, denied: outcome.denied.length, error: outcome.error },
  });
  updateTask(ctx.db, task.id, {
    sessionId: outcome.sessionId ?? task.sessionId,
    // A branch the human named wins; the agent's proposal is only kept otherwise.
    suggestedBranch: task.pushBranch ? null : (outcome.suggestedBranch ?? task.suggestedBranch),
    currentActivity: null,
  });
  if (task.status !== 'RUNNING') return; // canceled meanwhile

  decideNext(ctx, run, outcome, exitCode);
}

/** When to resume after a usage limit: 2 minutes after the reset, else after limit_retry_minutes; null when you resume. */
function resumeTime(ctx: OrcaContext, resetsAt: string | null): string | null {
  const a = ctx.settings.agents;
  if (!a.auto_resume) return null;
  const reset = resetsAt ? Date.parse(resetsAt) : NaN;
  if (Number.isFinite(reset) && reset > Date.now() - 60_000) return new Date(reset + 2 * 60_000).toISOString();
  return a.limit_retry_minutes ? new Date(Date.now() + a.limit_retry_minutes * 60_000).toISOString() : null;
}

/**
 * A non-zero exit counts as a failure only when the agent left nothing to
 * act on: no refused commands and no final message. (OpenCode exits 1 after
 * an error it recovered from, even though the run finished normally.)
 */
function exitedBadly(outcome: RunOutcome, exitCode: number | null | undefined): boolean {
  return exitCode !== undefined && exitCode !== 0 && outcome.denied.length === 0 && !outcome.finalText;
}

function decideNext(ctx: OrcaContext, run: Run, outcome: RunOutcome, exitCode: number | null | undefined): void {
  const task = getTask(ctx.db, run.taskId);
  const label = `orca T${task.id}`;

  if (outcome.rateLimited) {
    blockTask(ctx.db, task.id, 'rate_limit', `${run.agentType} hit a usage limit: ${outcome.error ?? ''}`.trim());
    // Pause the agent so its other tasks don't run into the same limit; it
    // resumes by itself when the limit resets (agents.auto_resume), else you
    // resume it (orca agents resume) or switch agents.
    const resumeAt = resumeTime(ctx, outcome.limitResetsAt ?? null);
    if (pauseAgent(ctx.db, run.agentType, `usage limit (T${task.id})`, resumeAt)) {
      recordEvent(ctx.db, 'agent.paused', { taskId: task.id, payload: { agent: run.agentType, reason: 'usage limit', resumeAt } });
      const when = resumeAt ? `resumes by itself at ${new Date(resumeAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : `orca agents resume ${run.agentType} --retry`;
      ctx.notify(`orca: ${run.agentType} paused`, `usage limit hit; ${when} (or orca retry T${task.id} --agent <other>)`);
    } else {
      ctx.notify(`${label}: usage limit`, `${run.agentType} is rate limited. Wait (orca retry) or switch agent.`);
    }
    return;
  }
  if (outcome.error || exitedBadly(outcome, exitCode)) {
    const detail = outcome.error ?? `agent exited with code ${exitCode ?? 'unknown'}`;
    blockTask(ctx.db, task.id, 'agent_error', detail);
    ctx.notify(`${label} blocked`, detail);
    return;
  }
  const workspace = task.workspacePath ?? '';
  const head = gitTry(workspace, ['rev-parse', 'HEAD']);
  if (task.baseCommit && head && head !== task.baseCommit) {
    blockTask(ctx.db, task.id, 'agent_committed', `the agent created commits (HEAD ${head.slice(0, 8)}); review the branch`);
    ctx.notify(`${label} blocked`, 'the agent committed by itself');
    return;
  }
  // Only shell commands can be approved (orca runs them). Other refused
  // tools (edits outside the worktree, web fetches) stay refused; the agent
  // already saw the refusal in its session.
  const shell = outcome.denied.filter((d) => isShellTool(d.tool));
  const other = outcome.denied.filter((d) => !isShellTool(d.tool));
  if (other.length) recordEvent(ctx.db, 'agent.tools_refused', { taskId: task.id, runId: run.id, payload: { tools: other } });
  if (shell.length > 0) {
    transaction(ctx.db, () => {
      for (const d of shell) insertApproval(ctx.db, { taskId: task.id, runId: run.id, tool: d.tool, command: d.command });
    });
    transitionTask(ctx.db, task.id, 'NEEDS_APPROVAL', { from: ['RUNNING'], event: { commands: shell.length } });
    // With the reviewer on, it looks first and notifies you only for what it won't run (approval-review-step).
    if (!ctx.settings.approvals.reviewer.enabled) ctx.notify(`${label} needs approval`, shell.map((d) => d.command).join('; '));
    return;
  }
  if (statusPorcelain(workspace) === '') {
    blockTask(ctx.db, task.id, 'no_changes', outcome.finalText ?? 'the agent finished without changing any files');
    ctx.notify(`${label} blocked`, 'the agent made no changes');
    return;
  }
  transitionTask(ctx.db, task.id, 'VERIFYING', { from: ['RUNNING'], patch: { currentActivity: 'waiting to verify' } });
}
